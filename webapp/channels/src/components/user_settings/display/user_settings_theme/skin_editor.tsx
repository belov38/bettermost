// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';

import {Button} from '@mattermost/compass-ui/components/button';
import {Checkbox} from '@mattermost/compass-ui/components/checkbox';
import {Select} from '@mattermost/compass-ui/components/select';
import {TextArea} from '@mattermost/compass-ui/components/text-area';

import {Preferences} from 'mattermost-redux/constants';
import {exportSkin, families, importSkin, readOptions, resolvePalette, resolveSkinProfile, skinLabel, writeOptions} from 'mattermost-redux/constants/skin_engine';
import type {SkinOptions} from 'mattermost-redux/constants/skin_engine';
import type {Theme, ThemeKey} from 'mattermost-redux/selectors/entities/preferences';

const messages = defineMessages({
    edit: {id: 'user.settings.display.theme.skin.edit', defaultMessage: 'Customize skin'},
    sample: {id: 'user.settings.display.theme.skin.sample', defaultMessage: 'How does the new design look?'},
    reply: {id: 'user.settings.display.theme.skin.reply', defaultMessage: 'Looks great!'},
    mode: {id: 'user.settings.display.theme.skin.mode', defaultMessage: 'Appearance'},
    light: {id: 'user.settings.display.theme.skin.light', defaultMessage: 'Light'},
    dark: {id: 'user.settings.display.theme.skin.dark', defaultMessage: 'Dark'},
    system: {id: 'user.settings.display.theme.skin.system', defaultMessage: 'Follow system'},
    font: {id: 'user.settings.display.theme.skin.font', defaultMessage: 'Font'},
    native: {id: 'user.settings.display.theme.skin.native', defaultMessage: 'System font'},
    lightPalette: {id: 'user.settings.display.theme.skin.lightPalette', defaultMessage: 'Light palette'},
    darkPalette: {id: 'user.settings.display.theme.skin.darkPalette', defaultMessage: 'Dark palette'},
    layout: {id: 'user.settings.display.theme.skin.layout', defaultMessage: 'Controls'},
    chat: {id: 'user.settings.display.theme.skin.chat', defaultMessage: 'Message style'},
    density: {id: 'user.settings.display.theme.skin.density', defaultMessage: 'Spacing'},
    compact: {id: 'user.settings.display.theme.skin.compact', defaultMessage: 'Compact'},
    normal: {id: 'user.settings.display.theme.skin.normal', defaultMessage: 'Standard'},
    relaxed: {id: 'user.settings.display.theme.skin.relaxed', defaultMessage: 'Spacious'},
    wallpaper: {id: 'user.settings.display.theme.skin.wallpaper', defaultMessage: 'Chat wallpaper'},
    size: {id: 'user.settings.display.theme.skin.size', defaultMessage: 'Message text'},
    composerSize: {id: 'user.settings.display.theme.skin.composerSize', defaultMessage: 'Composer text'},
    codeSize: {id: 'user.settings.display.theme.skin.codeSize', defaultMessage: 'Code text'},
    radius: {id: 'user.settings.display.theme.skin.radius', defaultMessage: 'Corner radius'},
    export: {id: 'user.settings.display.theme.skin.export', defaultMessage: 'Export JSON'},
    import: {id: 'user.settings.display.theme.skin.import', defaultMessage: 'Preview JSON'},
    reset: {id: 'user.settings.display.theme.skin.reset', defaultMessage: 'Reset skin'},
    transfer: {id: 'user.settings.display.theme.skin.transfer', defaultMessage: 'Skin JSON'},
    invalid: {id: 'user.settings.display.theme.skin.invalid', defaultMessage: 'Check the JSON format, version and available palettes.'},
});

type Props = {
    theme: Theme;
    allowed: string[];
    updateTheme: (theme: Theme) => void;
};

export default function SkinEditor({theme, allowed, updateTheme}: Props) {
    const {formatMessage} = useIntl();
    const [json, setJson] = useState('');
    const [error, setError] = useState(false);
    const t = (key: keyof typeof messages) => formatMessage(messages[key]);
    const key = resolvePalette(theme, Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches), allowed);
    if (!key) {
        return null;
    }
    const family = theme.type!.toLowerCase().replace(/(light|dark)$/, '');
    const options = readOptions(theme, allowed);
    const profile = resolveSkinProfile({...Preferences.THEMES[key], type: theme.type, skin: writeOptions(theme, options)})!;
    const update = (patch: SkinOptions) => {
        const next = {...options, ...patch};
        for (const side of ['light', 'dark'] as const) {
            const field = side === 'light' ? 'lightPalette' : 'darkPalette';
            if (!canUse(next[field] || family + side)) {
                next[field] = palettes(side)[0]?.value;
            }
        }
        updateTheme({...theme, skin: writeOptions(theme, next)});
        setError(false);
        setJson('');
    };
    const canUse = (id: string) => !allowed.length || allowed.includes(id);
    const layouts = families.filter((id) => canUse(id + 'light') || canUse(id + 'dark')).map((id) => ({value: id, label: skinLabel(id)}));
    const modes = (['light', 'dark', 'system'] as const).filter((mode) => mode === 'system' || families.some((id) => canUse(id + mode)));
    const palettes = (mode: 'light' | 'dark') => families.filter((id) => canUse(id + mode)).map((id) => ({value: id + mode, label: skinLabel(id)}));
    const chooser = (field: keyof SkinOptions, value: string, items: Array<{value: string; label: string}>) => (
        <Select
            id={'skin-' + field}
            size='small'
            label={t(field)}
            value={value}
            options={items}
            zIndex={2000}
            onChange={(next) => update({[field]: next})}
        />
    );
    const slider = (field: 'radius' | 'size' | 'composerSize' | 'codeSize', min: number, max: number) => (
        <label className='SkinEditor__range'>
            {t(field)}
            <span>{profile[field] + ' px'}</span>
            <input
                type='range'
                min={min}
                max={max}
                value={profile[field]}
                onChange={(event) => update({[field]: Number(event.target.value)})}
            />
        </label>
    );
    const load = () => {
        try {
            const parsed = importSkin(json, allowed);
            updateTheme({...Preferences.THEMES[parsed.type.toLowerCase() as ThemeKey], skin: parsed.skin});
            setError(false);
            setJson('');
        } catch {
            setError(true);
        }
    };

    return (
        <details className='SkinEditor'>
            <summary>{t('edit') + ' · ' + skinLabel(family)}</summary>
            <div className='SkinEditor__preview'>
                <span>{t('sample')}</span>
                <span>{t('reply')}</span>
            </div>
            <div className='SkinEditor__grid'>
                {chooser('mode', options.mode || (key.endsWith('dark') ? 'dark' : 'light'), modes.map((id) => ({value: id, label: t(id)})))}
                {chooser('font', options.font || profile.font, [
                    {value: 'default', label: 'Bettermost'},
                    {value: 'system', label: t('native')},
                    {value: 'openSans', label: 'Open Sans'},
                    {value: 'inter', label: 'Inter'},
                ])}
                {(['light', 'dark'] as const).map((mode) => {
                    const field = mode === 'light' ? 'lightPalette' : 'darkPalette';
                    const items = palettes(mode);
                    if (!items.length) {
                        return null;
                    }
                    return (
                        <div key={mode}>
                            {chooser(field, items.find((item) => item.value === (options[field] || family + mode))?.value || items[0].value, items)}
                        </div>
                    );
                })}
                {chooser('layout', options.layout || family, layouts)}
                {chooser('chat', options.chat || family, layouts)}
                {chooser('density', profile.density, (['compact', 'normal', 'relaxed'] as const).map((id) => ({value: id, label: t(id)})))}
                <Checkbox
                    id='skin-wallpaper'
                    checked={options.wallpaper !== false}
                    onChange={(event) => update({wallpaper: event.target.checked})}
                >{t('wallpaper')}</Checkbox>
                {slider('size', 12, 22)}
                {slider('composerSize', 12, 22)}
                {slider('codeSize', 10, 20)}
                {slider('radius', 0, 24)}
            </div>
            <div className='SkinEditor__actions'>
                <Button
                    type='button'
                    size='small'
                    emphasis='secondary'
                    onClick={() => {
                        setError(false);
                        setJson(exportSkin({...theme, skin: writeOptions(theme, options)}));
                    }}
                >{t('export')}</Button>
                <Button
                    type='button'
                    size='small'
                    emphasis='link'
                    onClick={() => {
                        updateTheme(Preferences.THEMES[theme.type!.toLowerCase() as ThemeKey]);
                        setError(false);
                        setJson('');
                    }}
                >{t('reset')}</Button>
            </div>
            <TextArea
                label={t('transfer')}
                value={json}
                rows={3}
                maxLength={4096}
                onFocus={(event) => event.target.select()}
                onChange={(event) => {
                    setJson(event.target.value);
                    setError(false);
                }}
                invalid={error}
                message={error ? t('invalid') : undefined}
            />
            <Button
                type='button'
                size='small'
                emphasis='secondary'
                disabled={!json.trim()}
                onClick={load}
            >{t('import')}</Button>
        </details>
    );
}
