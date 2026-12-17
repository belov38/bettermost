// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {withDatabase, withObservables} from '@nozbe/watermelondb/react';
import React, {useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Modal, Pressable, ScrollView, Text, useColorScheme, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {fetchMyPreferences, savePreference} from '@actions/remote/preference';
import Button from '@components/button';
import ChatWallpaper from '@components/post_list/chat_wallpaper';
import {Preferences} from '@constants';
import {hasConversationRows, onboardingChoices, onboardingPreferences, resolveSkin, type AppearanceMode} from '@constants/skin_engine';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {queryPreferencesByCategoryAndName, queryThemePreferences} from '@queries/servers/preference';
import {observeAllowedThemesKeys, observeConfigBooleanValue} from '@queries/servers/system';
import {isErrorWithStatusCode} from '@utils/errors';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {skinFont} from '@utils/theme/chat_skin';
import {typography} from '@utils/typography';

import type {WithDatabaseArgs} from '@typings/database/database';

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
    retry: {id: 'loading_error.retry', defaultMessage: 'Retry'},
});

const getStyles = makeStyleSheetFromTheme((theme) => ({
    screen: {flex: 1, backgroundColor: theme.centerChannelBg},
    body: {padding: 20, gap: 16, alignSelf: 'center', width: '100%', maxWidth: 560},
    title: {...typography('Heading', 500, 'SemiBold'), color: theme.centerChannelColor, textAlign: 'center'},
    label: {...typography('Body', 100, 'SemiBold'), color: theme.centerChannelColor, textAlign: 'center'},
    hint: {...typography('Body', 100), color: changeOpacity(theme.centerChannelColor, 0.72), textAlign: 'center'},
    modes: {flexDirection: 'row', backgroundColor: changeOpacity(theme.centerChannelColor, 0.06), borderRadius: 14, padding: 4},
    mode: {flex: 1, minHeight: 44, justifyContent: 'center', borderRadius: 10},
    active: {backgroundColor: theme.buttonBg},
    activeLabel: {color: theme.buttonColor},
    grid: {flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 12},
    card: {width: '48.5%', borderColor: changeOpacity(theme.centerChannelColor, 0.13), borderWidth: 2, borderRadius: 16, padding: 4, paddingBottom: 10, gap: 8, justifyContent: 'center'},
    selected: {borderColor: theme.buttonBg, backgroundColor: changeOpacity(theme.buttonBg, 0.09)},
    pressed: {opacity: 0.65},
    miniature: {position: 'absolute', left: 0, top: 0, bottom: 0, width: 28, paddingTop: 12, gap: 10, alignItems: 'center'},
    miniRow: {flexDirection: 'row', gap: 2, alignItems: 'center'},
    miniHash: {fontSize: 11, lineHeight: 12, fontWeight: '600', width: 8},
    miniIcon: {width: 8, height: 8},
    miniLine: {width: 10, height: 2, opacity: 0.6},
    sample: {minHeight: 114, gap: 5, padding: 6, paddingLeft: 31, overflow: 'hidden', borderRadius: 10, alignItems: 'flex-start'},
    message: {paddingVertical: 4, paddingHorizontal: 6, fontSize: 13},
    author: {fontWeight: '600', fontSize: 13},
    own: {alignSelf: 'flex-end'},
    footer: {flexDirection: 'row', padding: 20, alignItems: 'center', justifyContent: 'space-between'},
}));

type Props = {userId: string; pending: number; themes: number; allowed: string[]; custom: boolean};

export function SkinOnboarding({userId, pending, themes, allowed, custom}: Props) {
    const theme = useTheme();
    const styles = getStyles(theme);
    const server = useServerUrl();
    const insets = useSafeAreaInsets();
    const {formatMessage} = useIntl();
    const t = (key: keyof typeof messages) => formatMessage(messages[key]);
    const dark = useColorScheme() === 'dark';
    const [mode, setMode] = useState<AppearanceMode>('system');
    const [family, setFamily] = useState('default');
    const [all, setAll] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<'save' | 'reload'>();
    const [hidden, setHidden] = useState(false);
    const reloadOnly = failure === 'reload';
    const submit = usePreventDoubleTap(async (prefs: PreferenceType[], skip: boolean) => {
        if (busy) {
            return;
        }
        if (reloadOnly && skip) {
            setHidden(true);
            return;
        }
        setBusy(true);
        if (!reloadOnly) {
            const {error} = await savePreference(server, prefs);
            if (!isErrorWithStatusCode(error) || error.status_code !== 409) {
                setBusy(false);
                setFailure(error ? 'save' : undefined);
                setHidden(skip || !error);
                return;
            }
        }

        // Another session already chose. Retry the read without resubmitting this choice.
        const {error} = await fetchMyPreferences(server);
        setBusy(false);
        setFailure(error ? 'reload' : undefined);
        setHidden(!error);
    });

    if (!pending || themes || hidden) {
        return null;
    }
    const choices = (side: AppearanceMode) => onboardingChoices(allowed, side, dark, custom);
    const modes = (['system', 'light', 'dark'] as const).filter((side) => choices(side).length);
    const active = modes.includes(mode) ? mode : modes[0];
    const items = choices(active);
    const selected = items.find((item) => item.family === family) || items[0];
    if (!selected) {
        return null;
    }

    const finish = (skip: boolean) => {
        const prefs = onboardingPreferences(userId, skip ? undefined : {...Preferences.THEMES[selected.key], skin: selected.skin});
        submit(prefs, skip);
    };

    return (
        <Modal
            animationType='slide'
            onRequestClose={() => finish(true)}
        >
            <View style={[styles.screen, {paddingTop: insets.top, paddingBottom: insets.bottom}]}>
                <ScrollView contentContainerStyle={styles.body}>
                    <Text style={styles.title}>{t('title')}</Text>
                    <Text style={styles.hint}>{t('hint')}</Text>
                    {modes.length > 1 && <View style={styles.modes}>
                        {modes.map((side) => (
                            <Pressable
                                key={side}
                                accessibilityRole='radio'
                                accessibilityState={{checked: active === side}}
                                disabled={busy || reloadOnly}
                                onPress={() => setMode(side)}
                                style={({pressed}) => [styles.mode, active === side && styles.active, pressed && styles.pressed]}
                            >
                                <Text style={[styles.label, active === side && styles.activeLabel]}>{t(side)}</Text>
                            </Pressable>
                        ))}
                    </View>}
                    <View style={styles.grid}>
                        {items.slice(0, all ? items.length : 5).map((item) => {
                            const preset = Preferences.THEMES[item.key];
                            const profile = resolveSkin(preset);
                            const message = {...skinFont(profile), color: preset.centerChannelColor, borderRadius: profile?.bubbleRadius};
                            return (
                                <Pressable
                                    key={item.family}
                                    accessibilityRole='radio'
                                    accessibilityLabel={item.label}
                                    accessibilityState={{checked: selected === item}}
                                    disabled={busy || reloadOnly}
                                    onPress={() => setFamily(item.family)}
                                    style={({pressed}) => [styles.card, selected === item && styles.selected, pressed && styles.pressed]}
                                >
                                    <View style={[styles.sample, {backgroundColor: preset.centerChannelBg}]}>
                                        <ChatWallpaper theme={preset}/>
                                        <View style={[styles.miniature, {backgroundColor: preset.sidebarBg}]}>
                                            {[0, 1, 2].map((row) => {
                                                const color = row === 0 ? preset.buttonBg : preset.sidebarText;
                                                return (
                                                    <View
                                                        key={row}
                                                        style={styles.miniRow}
                                                    >
                                                        {profile?.navigation === 'discord' ? (
                                                            <Text style={[styles.miniHash, {color}]}>{'#'}</Text>
                                                        ) : (
                                                            <View style={[styles.miniIcon, {backgroundColor: color, borderRadius: hasConversationRows(profile?.navigation) ? 4 : 1}]}/>
                                                        )}
                                                        <View style={[styles.miniLine, {backgroundColor: color}]}/>
                                                    </View>
                                                );
                                            })}
                                        </View>
                                        <Text style={[styles.author, {...skinFont(profile, true), color: profile?.authors[0] || preset.linkColor}]}>{'Alex'}</Text>
                                        <Text style={[styles.message, message, {backgroundColor: profile?.received || undefined}]}>{t('sample')}</Text>
                                        <Text style={[styles.message, message, styles.own, {backgroundColor: profile?.own || undefined}]}>{t('reply')}</Text>
                                    </View>
                                    <Text style={styles.label}>{item.label}</Text>
                                </Pressable>
                            );
                        })}
                        {!all && items.length > 5 && (
                            <Pressable
                                accessibilityRole='button'
                                disabled={busy || reloadOnly}
                                onPress={() => setAll(true)}
                                style={({pressed}) => [styles.card, pressed && styles.pressed]}
                            >
                                <Text style={styles.label}>{t('all')}</Text>
                            </Pressable>
                        )}
                    </View>
                </ScrollView>
                {failure && (
                    <Text
                        accessibilityRole='alert'
                        style={styles.hint}
                    >{t(reloadOnly ? 'reloadError' : 'error')}</Text>
                )}
                <View style={styles.footer}>
                    <Button
                        theme={theme}
                        disabled={busy}
                        emphasis='tertiary'
                        text={t('skip')}
                        onPress={() => finish(true)}
                    />
                    <Button
                        theme={theme}
                        disabled={busy}
                        text={t(reloadOnly ? 'retry' : 'next')}
                        onPress={() => finish(false)}
                    />
                </View>
            </View>
        </Modal>
    );
}

const enhanced = withObservables([], ({database}: WithDatabaseArgs) => ({
    pending: queryPreferencesByCategoryAndName(database, Preferences.CATEGORIES.DISPLAY_SETTINGS, 'skin_onboarding', 'pending').observeCount(false),
    themes: queryThemePreferences(database).observeCount(false),
    allowed: observeAllowedThemesKeys(database),
    custom: observeConfigBooleanValue(database, 'AllowCustomThemes', true),
}));

export default withDatabase(enhanced(SkinOnboarding));
