// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Clipboard from '@react-native-clipboard/clipboard';
import React, {useState} from 'react';
import {useIntl} from 'react-intl';
import {Alert, Pressable, ScrollView, Text, useColorScheme, View} from 'react-native';

import Button from '@components/button';
import ChatWallpaper from '@components/post_list/chat_wallpaper';
import SettingOption from '@components/settings/option';
import {Preferences} from '@constants';
import {exportSkin, families, importSkin, readOptions, resolveSkinProfile, skinLabel, type SkinOptions, writeOptions} from '@constants/skin_engine';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme, parseThemePreference} from '@utils/theme';
import {chatSkinKey, skinFont} from '@utils/theme/chat_skin';
import {typography} from '@utils/typography';

import messages from './skin_labels';

const getStyles = makeStyleSheetFromTheme((t) => ({
    panel: {gap: 12, marginBottom: 20},
    row: {flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8},
    options: {flexDirection: 'row', gap: 6, paddingVertical: 4},
    pressed: {opacity: 0.65},
    option: {paddingHorizontal: 12, minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center', backgroundColor: changeOpacity(t.centerChannelColor, 0.06), borderRadius: 10},
    selected: {backgroundColor: t.buttonBg},
    selectedLabel: {color: t.buttonColor},
    label: {color: t.centerChannelColor, ...typography('Body', 100)},
    title: {color: t.centerChannelColor, flexGrow: 1, flexShrink: 1, ...typography('Body', 100, 'SemiBold')},
    sample: {overflow: 'hidden', padding: 12, borderWidth: 1, borderColor: changeOpacity(t.centerChannelColor, 0.2), borderRadius: 12},
    message: {paddingVertical: 6, paddingHorizontal: 10, alignSelf: 'flex-start'},
    own: {alignSelf: 'flex-end'},
}));

type ChoicesProps<T extends string> = {
    title: string;
    selected: T;
    options: Array<[T, string]>;
    onSelect: (key: T) => void;
};

function Choices<T extends string>({title, selected, options, onSelect}: ChoicesProps<T>) {
    const styles = getStyles(useTheme());

    return (
        <View>
            <Text style={styles.title}>{title}</Text>
            <ScrollView
                horizontal={true}
                contentContainerStyle={styles.options}
            >
                {options.map(([key, label]) => (
                    <Pressable
                        key={key}
                        accessibilityRole='radio'
                        accessibilityLabel={title + ', ' + label}
                        accessibilityState={{checked: selected === key}}
                        onPress={() => onSelect(key)}
                        style={({pressed}) => [styles.option, selected === key && styles.selected, pressed && styles.pressed]}
                    >
                        <Text style={[styles.label, selected === key && styles.selectedLabel]}>{label}</Text>
                    </Pressable>
                ))}
            </ScrollView>
        </View>
    );
}

type Props = {
    theme: Theme;
    allowed: string[];
    save: (theme: Theme) => Promise<boolean>;
};

export default function SkinEditor({theme, allowed, save}: Props) {
    const {formatMessage} = useIntl();
    const label = (key: keyof typeof messages) => formatMessage(messages[key]);
    const dark = useColorScheme() === 'dark';
    const styles = getStyles(theme);
    const [expanded, setExpanded] = useState(false);
    const [source, setSource] = useState(theme);
    const [options, setOptions] = useState<SkinOptions>(() => readOptions(theme, allowed));
    const key = chatSkinKey(theme);
    const available = families.filter((family) => allowed.includes(family + 'light') || allowed.includes(family + 'dark'));
    if (!available.length) {
        return null;
    }

    const paste = async () => {
        try {
            const imported = importSkin(await Clipboard.getString(), allowed);
            const preset = Preferences.THEMES[imported.type.toLowerCase() as ChatSkinKey];
            const next = {...preset, skin: imported.skin};
            if (await save(next)) {
                setSource(next);
                setOptions(readOptions(next, allowed));
            }
        } catch {
            Alert.alert(label('invalid'));
        }
    };

    const pasteButton = (
        <Button
            theme={theme}
            text={label('import')}
            size='s'
            emphasis='secondary'
            onPress={paste}
            testID='skin.import'
        />
    );
    if (!key || !allowed.includes(key)) {
        return <View style={styles.panel}>{pasteButton}</View>;
    }

    const base = Preferences.THEMES[key];
    const draft = (values: SkinOptions) => {
        const skin = writeOptions(source, values);
        return skin === '{}' ? base : {...base, skin};
    };
    const preview = parseThemePreference(JSON.stringify(draft(options)), dark, allowed)!;
    const profile = resolveSkinProfile(preview)!;
    const mode = options.mode ?? (key.endsWith('dark') ? 'dark' : 'light');
    const family = key.replace(/(light|dark)$/, '');
    const update = (patch: SkinOptions) => setOptions({...options, ...patch});
    const copy = () => {
        try {
            Clipboard.setString(exportSkin(draft(options)));
            Alert.alert(label('copied'));
        } catch {
            Alert.alert(label('copyError'));
        }
    };

    const selectMode = (value: NonNullable<SkinOptions['mode']>) => {
        const next = {...options, mode: value};
        for (const side of ['light', 'dark'] as const) {
            const field = `${side}Palette` as const;
            if (!allowed.includes(next[field] || family + side)) {
                next[field] = allowed.find((name) => name.endsWith(side));
            }
        }
        if (expanded) {
            setOptions(next);
        } else {
            save(draft(next));
        }
    };
    const variants = (side: 'light' | 'dark') => available.filter((name) => allowed.includes(name + side));
    const stylesFor = (field: 'layout' | 'chat' | 'lightPalette' | 'darkPalette', side?: 'light' | 'dark') => {
        const names = side ? variants(side) : available;
        const choices: Array<[string, string]> = names.map((name) => [name + (side || ''), skinLabel(name)]);
        return choices.length > 1 && (
            <Choices
                title={label(field)}
                selected={options[field] ?? family + (side || '')}
                options={choices}
                onSelect={(value) => update({[field]: value})}
            />
        );
    };
    const stepper = (field: 'size' | 'codeSize' | 'composerSize' | 'radius', min: number, max: number, value: number) => (
        <View style={styles.row}>
            <Text style={styles.title}>{label(field)}</Text>
            <Button
                theme={theme}
                text={'−'}
                accessibilityLabel={label(field) + ' −'}
                emphasis='secondary'
                disabled={value <= min}
                onPress={() => update({[field]: value - 1})}
                testID={'skin.' + field + '.minus'}
            />
            <Text style={styles.label}>{value}</Text>
            <Button
                theme={theme}
                text={'+'}
                accessibilityLabel={label(field) + ' +'}
                emphasis='secondary'
                disabled={value >= max}
                onPress={() => update({[field]: value + 1})}
                testID={'skin.' + field + '.plus'}
            />
        </View>
    );
    const text = {...typography('Body', 200), ...skinFont(profile), color: preview.centerChannelColor, fontSize: profile.size, lineHeight: Math.ceil(profile.size * 1.4)};
    return (
        <View style={styles.panel}>
            {variants('light').length > 0 && variants('dark').length > 0 && (
                <Choices
                    title={label('mode')}
                    options={[['light', label('light')], ['dark', label('dark')], ['system', label('auto')]]}
                    selected={mode}
                    onSelect={selectMode}
                />
            )}
            <View style={styles.row}>
                <Button
                    theme={theme}
                    text={label(expanded ? 'close' : 'customize')}
                    size='s'
                    emphasis='primary'
                    testID='skin.toggle'
                    onPress={() => {
                        setSource(theme);
                        setOptions(readOptions(theme, allowed));
                        setExpanded(!expanded);
                    }}
                />
                {pasteButton}
                <Button
                    theme={theme}
                    text={label('copy')}
                    size='s'
                    emphasis='secondary'
                    testID='skin.copy'
                    onPress={copy}
                />
            </View>
            {expanded && (
                <>
                    {stylesFor('lightPalette', 'light')}
                    {stylesFor('darkPalette', 'dark')}
                    {stylesFor('layout')}
                    {stylesFor('chat')}
                    <Choices
                        title={label('font')}
                        options={[['default', label('default')], ['system', label('systemFont')], ['inter', 'Inter'], ['openSans', 'Open Sans']]}
                        selected={profile.font}
                        onSelect={(font: NonNullable<SkinOptions['font']>) => update({font})}
                    />
                    <Choices
                        title={label('density')}
                        options={[['compact', label('compact')], ['normal', label('normal')], ['relaxed', label('relaxed')]]}
                        selected={profile.density}
                        onSelect={(density: NonNullable<SkinOptions['density']>) => update({density})}
                    />
                    {stepper('size', 12, 22, profile.size)}
                    {stepper('composerSize', 12, 22, profile.composerSize)}
                    {stepper('codeSize', 10, 20, profile.codeSize)}
                    {stepper('radius', 0, 24, profile.radius)}
                    <SettingOption
                        type='toggle'
                        label={label('wallpaper')}
                        selected={options.wallpaper ?? true}
                        action={(value: boolean) => update({wallpaper: value})}
                        testID='skin.wallpaper'
                    />
                    <View
                        style={[styles.sample, {backgroundColor: preview.centerChannelBg, gap: {compact: 4, normal: 8, relaxed: 16}[profile.density]}]}
                        testID='skin.preview'
                    >
                        <ChatWallpaper theme={preview}/>
                        <Text style={[styles.message, text, {backgroundColor: profile.received || undefined, borderRadius: profile.bubbleRadius}]}>{label('sample')}</Text>
                        <Text style={[styles.message, text, styles.own, {backgroundColor: profile.own || undefined, borderRadius: profile.bubbleRadius}]}>{label('reply')}</Text>
                        <Text style={[styles.message, text, {backgroundColor: preview.centerChannelBg, fontSize: profile.composerSize, lineHeight: Math.ceil(profile.composerSize * 1.4)}]}>{label('input')}</Text>
                    </View>
                    <View style={styles.row}>
                        <Button
                            theme={theme}
                            text={label('apply')}
                            onPress={() => save(draft(options))}
                            testID='skin.apply'
                        />
                        <Button
                            theme={theme}
                            text={label('reset')}
                            emphasis='secondary'
                            onPress={() => {
                                setSource(base);
                                setOptions({});
                            }}
                            testID='skin.reset'
                        />
                    </View>
                </>
            )}
        </View>
    );
}
