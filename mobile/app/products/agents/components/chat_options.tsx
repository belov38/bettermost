// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {getAgentAccess, modeDescriptions, modeLabels} from '@agents/access_mode';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import type {AgentChatDraft} from '@agents/store/harness_store';
import type {AgentProviderInstance, AgentRuntimeMode} from '@agents/types';

const messages = defineMessages({
    title: {id: 'agents.new_chat.settings', defaultMessage: 'Chat settings'},
    permissions: {id: 'agents.new_chat.permissions', defaultMessage: 'Permissions for this chat'},
    more: {id: 'agents.new_chat.advanced', defaultMessage: 'More options'},
    name: {id: 'agents.new_chat.name', defaultMessage: 'Chat title'},
    automatic: {id: 'agents.new_chat.automatic', defaultMessage: 'Choose automatically'},
    folder: {id: 'agents.new_chat.folder', defaultMessage: 'Working folder'},
    cancel: {id: 'mobile.post.cancel', defaultMessage: 'Cancel'},
    done: {id: 'mobile.manage_members.done', defaultMessage: 'Done'},
    save: {id: 'agents.chat_options.save', defaultMessage: 'Save changes'},
    saving: {id: 'agents.chat_options.saving', defaultMessage: 'Saving…'},
    nextRequests: {id: 'agents.chat_options.future', defaultMessage: 'Changes apply to future requests in this chat.'},
    retry: {id: 'agents.chat_options.refresh', defaultMessage: 'Check again'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    overlay: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'flex-end',
        backgroundColor: changeOpacity('#000000', 0.42),
    },
    backdrop: {
        width: '100%',
        flexGrow: 1,
    },
    panel: {
        width: '100%',
        maxWidth: 560,
        maxHeight: '94%',
        backgroundColor: theme.centerChannelBg,
        borderTopLeftRadius: 24,
        borderTopRightRadius: 24,
        paddingHorizontal: 20,
        paddingTop: 8,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        minHeight: 56,
    },
    heading: {
        flex: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Heading', 300),
    },
    close: {
        width: 44,
        height: 44,
        marginRight: -12,
        alignItems: 'center',
        justifyContent: 'center',
    },
    label: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    group: {
        gap: 8,
        paddingVertical: 8,
    },
    option: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 10,
        gap: 12,
    },
    column: {
        flex: 1,
        gap: 2,
    },
    error: {
        color: theme.errorTextColor,
        ...golosTypography('Body', 75),
    },
    retry: {minHeight: 44, justifyContent: 'center'},
    retryText: {color: theme.linkColor, ...golosTypography('Body', 100, 'SemiBold')},
    muted: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...golosTypography('Body', 75),
    },
    more: {
        borderTopWidth: 1,
        borderTopColor: changeOpacity(theme.centerChannelColor, 0.1),
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 48,
        justifyContent: 'space-between',
    },
    input: {
        color: theme.centerChannelColor,
        borderRadius: 10,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.06),
        minHeight: 46,
        paddingHorizontal: 12,
        ...golosTypography('Body', 100),
    },
    done: {
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.buttonBg,
        borderRadius: 24,
        marginTop: 12,
        minHeight: 48,
    },
    doneText: {
        color: theme.buttonColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    pressed: {opacity: 0.72},
    disabled: {opacity: 0.48},
}));

export type ChatOptionsValue = Pick<AgentChatDraft, 'runtimeMode' | 'title' | 'cwd'>;

type Props = {
    provider?: AgentProviderInstance;
    existing?: boolean;
    lockedReason?: string;
    error?: string;
    saving?: boolean;
    onRetry?: () => void;
    value: ChatOptionsValue;
    workspaceRoot?: string;
    onCancel: () => void;
    onSave: (value: ChatOptionsValue) => void;
};

const ChatOptions = ({provider, value, workspaceRoot, onCancel, onSave, existing = false, lockedReason, saving, error, onRetry}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const insets = useSafeAreaInsets();
    const [chosenMode, setRuntimeMode] = useState<AgentRuntimeMode>();
    const [changedTitle, setTitle] = useState<string>();
    const title = changedTitle ?? value.title;
    const [cwd, setCwd] = useState(value.cwd);
    const [expanded, setExpanded] = useState(Boolean(title || cwd));
    const access = getAgentAccess(provider, chosenMode || value.runtimeMode);
    const runtimeMode = existing ? chosenMode || value.runtimeMode : access.mode;
    const readOnly = Boolean(lockedReason || saving);
    const unchanged = existing && (title || '').trim() === (value.title || '').trim() && runtimeMode === value.runtimeMode;
    const invalidTitle = existing && Boolean(value.title?.trim()) && !title?.trim();
    const disabled = readOnly || unchanged || invalidTitle || (access.unavailable && (!existing || Boolean(chosenMode)));
    const showCurrent = existing && !access.modes.some((mode) => mode === runtimeMode);
    const current = (runtimeMode && access.mode) || 'default';
    const close = () => {
        if (!saving) {
            onCancel();
        }
    };
    let saveLabel = existing ? messages.save : messages.done;
    if (saving) {
        saveLabel = messages.saving;
    }

    return (
        <Modal
            animationType='slide'
            transparent={true}
            onRequestClose={close}
        >
            <KeyboardAvoidingView
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
                style={[styles.overlay, {paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right}]}
            >
                <Pressable
                    accessible={false}
                    style={styles.backdrop}
                    onPress={close}
                />
                <View style={[styles.panel, {paddingBottom: Math.max(12, insets.bottom)}]}>
                    <View style={styles.header}>
                        <Text
                            accessibilityRole='header'
                            style={styles.heading}
                        >
                            {intl.formatMessage(messages.title)}
                        </Text>
                        <Pressable
                            accessibilityRole='button'
                            accessibilityLabel={intl.formatMessage(messages.cancel)}
                            disabled={saving}
                            onPress={close}
                            style={({pressed}) => [styles.close, pressed && styles.pressed]}
                            testID='agent_threads_list.options.cancel'
                        >
                            <CompassIcon
                                name='close'
                                size={22}
                                color={theme.centerChannelColor}
                            />
                        </Pressable>
                    </View>
                    <ScrollView
                        keyboardShouldPersistTaps='handled'
                        bounces={false}
                    >
                        <View style={styles.group}>
                            <FormattedText
                                {...messages.permissions}
                                style={styles.label}
                            />
                            {existing && (
                                <FormattedText
                                    {...messages.nextRequests}
                                    style={styles.muted}
                                />
                            )}
                            {showCurrent && (
                                <View>
                                    <FormattedText
                                        {...modeLabels[current]}
                                        style={styles.label}
                                    />
                                    <FormattedText
                                        {...modeDescriptions[current]}
                                        style={styles.muted}
                                    />
                                </View>
                            )}
                            {!existing && access.unavailable && (
                                <FormattedText
                                    {...access.hint}
                                    style={styles.muted}
                                />
                            )}
                            {!existing && !access.modes.length && !access.unavailable && (
                                <FormattedText
                                    {...modeDescriptions[access.label]}
                                    style={styles.muted}
                                />
                            )}
                            {access.modes.map((mode) => {
                                const checked = mode === runtimeMode;
                                return (
                                    <Pressable
                                        key={mode}
                                        accessibilityRole='radio'
                                        accessibilityLabel={intl.formatMessage(modeLabels[mode])}
                                        accessibilityHint={intl.formatMessage(modeDescriptions[mode])}
                                        accessibilityState={{checked}}
                                        disabled={readOnly}
                                        onPress={() => setRuntimeMode(mode)}
                                        style={({pressed}) => [styles.option, readOnly && styles.disabled, pressed && styles.pressed]}
                                        testID={`agent_threads_list.mode.${mode}`}
                                    >
                                        <CompassIcon
                                            name={checked ? 'record-circle-outline' : 'circle-outline'}
                                            color={checked ? theme.buttonBg : changeOpacity(theme.centerChannelColor, 0.56)}
                                            size={22}
                                        />
                                        <View style={styles.column}>
                                            <FormattedText
                                                {...modeLabels[mode]}
                                                style={styles.label}
                                            />
                                            <FormattedText
                                                {...modeDescriptions[mode]}
                                                style={styles.muted}
                                            />
                                        </View>
                                    </Pressable>
                                );
                            })}
                        </View>
                        {!existing && (
                            <Pressable
                                accessibilityRole='button'
                                accessibilityLabel={intl.formatMessage(messages.more)}
                                accessibilityState={{expanded}}
                                onPress={() => setExpanded(!expanded)}
                                style={({pressed}) => [styles.more, pressed && styles.pressed]}
                                testID='agent_threads_list.options.advanced'
                            >
                                <FormattedText
                                    {...messages.more}
                                    style={styles.label}
                                />
                                <CompassIcon
                                    name={expanded ? 'chevron-up' : 'chevron-down'}
                                    size={18}
                                    color={theme.centerChannelColor}
                                />
                            </Pressable>
                        )}
                        {(existing || expanded) && (
                            <View style={styles.group}>
                                <FormattedText
                                    {...messages.name}
                                    style={styles.label}
                                />
                                <TextInput
                                    accessibilityLabel={intl.formatMessage(messages.name)}
                                    placeholder={intl.formatMessage(messages.automatic)}
                                    placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.6)}
                                    editable={!readOnly}
                                    onChangeText={setTitle}
                                    style={styles.input}
                                    value={title}
                                    testID='agent_threads_list.options.title'
                                />
                                {!existing && (
                                    <>
                                        <FormattedText
                                            {...messages.folder}
                                            style={styles.label}
                                        />
                                        <TextInput
                                            accessibilityLabel={intl.formatMessage(messages.folder)}
                                            autoCapitalize='none'
                                            autoCorrect={false}
                                            placeholder={workspaceRoot || intl.formatMessage(messages.automatic)}
                                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.6)}
                                            onChangeText={setCwd}
                                            style={styles.input}
                                            value={cwd}
                                            testID='agent_threads_list.options.cwd'
                                        />
                                    </>
                                )}
                            </View>
                        )}
                    </ScrollView>
                    {Boolean(lockedReason || error) && (
                        <Text
                            accessibilityRole='alert'
                            style={error ? styles.error : styles.muted}
                            testID='agents.chat_options.notice'
                        >
                            {lockedReason || error}
                        </Text>
                    )}
                    {onRetry && (
                        <Pressable
                            accessibilityRole='button'
                            onPress={onRetry}
                            style={styles.retry}
                        >
                            <FormattedText
                                {...messages.retry}
                                style={styles.retryText}
                            />
                        </Pressable>
                    )}
                    <Pressable
                        accessibilityRole='button'
                        disabled={disabled}
                        onPress={() => onSave({runtimeMode, title: title?.trim(), cwd: cwd?.trim()})}
                        style={({pressed}) => [styles.done, disabled && styles.disabled, pressed && styles.pressed]}
                        testID='agent_threads_list.options.done'
                    >
                        <FormattedText
                            {...saveLabel}
                            style={styles.doneText}
                        />
                    </Pressable>
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );
};

export default ChatOptions;
