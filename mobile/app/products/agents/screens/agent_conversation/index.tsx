// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type ReactNode, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Platform, Pressable, StyleSheet, Text, View} from 'react-native';

import {modeLabels} from '@agents/access_mode';
import AgentProviderIcon, {formatDriverLabel} from '@agents/components/agent_provider_icon';
import useAgentStatusBar from '@agents/hooks/use_agent_status_bar';
import {goToAgentEnvironment, goToAgentThreadsList} from '@agents/screens/navigation';
import harnessStore, {useHarnessState} from '@agents/store/harness_store';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import RoundedHeaderContext from '@components/rounded_header_context';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {HANDLE_HEIGHT} from '@screens/bottom_sheet';
import {bottomSheet, dismissBottomSheet} from '@screens/navigation';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import {AgentConversationContext} from './context';
import ConversationSettings, {getThreadProvider} from './settings';

import type {AgentThread} from '@agents/types';

const messages = defineMessages({
    back: {id: 'generic.back', defaultMessage: 'Back'},
    options: {id: 'agents.conversation.options', defaultMessage: 'Chat options'},
    chatSettings: {id: 'agents.new_chat.settings', defaultMessage: 'Chat settings'},
    chats: {id: 'agents.chat_options.inbox', defaultMessage: 'All agent chats'},
    resume: {id: 'agents.inbox.resume', defaultMessage: 'Continue draft'},
    newChat: {id: 'agents.threads_list.new_chat', defaultMessage: 'New chat'},
    settings: {id: 'agents.conversation.settings', defaultMessage: 'Agent settings'},
    untitled: {id: 'agents.threads_list.untitled', defaultMessage: 'New agent chat'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {flex: 1},
    conversation: {backgroundColor: theme.centerChannelBg},
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 6,
        paddingVertical: 6,
        gap: 4,
        borderBottomColor: changeOpacity(theme.centerChannelColor, 0.1),
        borderBottomWidth: StyleSheet.hairlineWidth,
    },
    button: {width: 44, height: 44, alignItems: 'center', justifyContent: 'center'},
    pressed: {opacity: 0.6},
    center: {flex: 1, alignItems: 'center', gap: 2},
    title: {color: theme.centerChannelColor, ...golosTypography('Body', 200, 'SemiBold')},
    model: {flexDirection: 'row', alignItems: 'center', gap: 5},
    subtitle: {color: changeOpacity(theme.centerChannelColor, 0.7), flexShrink: 1, ...golosTypography('Body', 75)},
    action: {flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 52, paddingHorizontal: 8},
    actionText: {flex: 1, gap: 2},
    label: {color: theme.centerChannelColor, ...golosTypography('Body', 100)},
}));

type Props = {
    thread?: AgentThread;
    onBack: () => void;
    children: ReactNode;
};

export default function AgentConversationScreen({thread, onBack, children}: Props) {
    const styles = getStyleSheet(useTheme());

    // Keep the post list and draft mounted when a notification lookup resolves.
    return (
        <AgentConversationContext.Provider value={thread}>
            <View
                style={[styles.container, thread && styles.conversation]}
                testID={thread ? 'agent_conversation.screen' : undefined}
            >
                {thread ? (
                    <AgentConversationHeader
                        thread={thread}
                        onBack={onBack}
                    />
                ) : <RoundedHeaderContext/>}
                {children}
            </View>
        </AgentConversationContext.Provider>
    );
}

function AgentConversationHeader({thread, onBack}: {thread: AgentThread; onBack: () => void}) {
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const intl = useIntl();
    const serverUrl = useServerUrl();
    const {providers} = useHarnessState(serverUrl);
    const [showSettings, setShowSettings] = useState(false);
    useAgentStatusBar(theme.centerChannelBg);
    const provider = getThreadProvider(thread, providers);
    const mode = intl.formatMessage(modeLabels[thread.runtime_mode || 'default'] || modeLabels.default);
    const model = provider?.models?.find((candidate) => candidate.id === thread.model);
    const subtitle = [provider?.display_name || formatDriverLabel(thread.driver_kind), model?.display_name || thread.model].filter(Boolean).join(' · ');

    const showOptions = usePreventDoubleTap(() => {
        const draft = harnessStore.getChatDraft(serverUrl).value;
        const hasDraft = Boolean(draft.prompt.trim() || draft.files?.length || draft.title || draft.cwd);
        const actions = [
            {label: messages.chatSettings, icon: 'shield-outline', open: () => setShowSettings(true)},
            {label: hasDraft ? messages.resume : messages.newChat, icon: 'plus', open: () => goToAgentThreadsList({openComposer: true})},
            {label: messages.chats, icon: 'message-text-outline', open: () => goToAgentThreadsList()},
            {label: messages.settings, icon: 'cog-outline', open: () => goToAgentEnvironment()},
        ] as const;
        const renderOptions = () => (
            <View>
                {actions.map(({label, icon, open}) => (
                    <Pressable
                        key={label.id}
                        accessibilityRole='button'
                        accessibilityLabel={intl.formatMessage(label)}
                        accessibilityValue={label === messages.chatSettings ? {text: mode} : undefined}
                        onPress={async () => {
                            await dismissBottomSheet();
                            open();
                        }}
                        style={({pressed}) => [styles.action, pressed && styles.pressed]}
                    >
                        <CompassIcon
                            name={icon}
                            color={theme.centerChannelColor}
                            size={22}
                        />
                        <View style={styles.actionText}>
                            <FormattedText
                                {...label}
                                style={styles.label}
                            />
                            {label === messages.chatSettings && <Text style={styles.subtitle}>{mode}</Text>}
                        </View>
                    </Pressable>
                ))}
            </View>
        );
        bottomSheet(renderOptions, [1, HANDLE_HEIGHT + (52 * actions.length) + 40]);
    });

    return (
        <View style={styles.header}>
            <Pressable
                accessibilityLabel={intl.formatMessage(messages.back)}
                accessibilityRole='button'
                onPress={onBack}
                style={({pressed}) => [styles.button, pressed && styles.pressed]}
            >
                <CompassIcon
                    name={Platform.OS === 'ios' ? 'arrow-back-ios' : 'arrow-left'}
                    color={theme.centerChannelColor}
                    size={22}
                />
            </Pressable>
            <View style={styles.center}>
                <Text
                    accessibilityRole='header'
                    numberOfLines={1}
                    style={styles.title}
                >
                    {thread.title?.trim() || intl.formatMessage(messages.untitled)}
                </Text>
                <View style={styles.model}>
                    <AgentProviderIcon
                        driverKind={thread.driver_kind}
                        color={styles.subtitle.color}
                        size={15}
                    />
                    <Text
                        numberOfLines={1}
                        style={styles.subtitle}
                    >
                        {subtitle}
                    </Text>
                </View>
            </View>
            <Pressable
                accessibilityRole='button'
                accessibilityLabel={intl.formatMessage(messages.options)}
                accessibilityValue={{text: mode}}
                onPress={showOptions}
                style={({pressed}) => [styles.button, pressed && styles.pressed]}
                testID='agent_conversation.options'
            >
                <CompassIcon
                    name='dots-horizontal'
                    color={theme.centerChannelColor}
                    size={24}
                />
            </Pressable>
            {showSettings && (
                <ConversationSettings
                    key={thread.id}
                    thread={thread}
                    onCancel={() => setShowSettings(false)}
                />
            )}
        </View>
    );
}
