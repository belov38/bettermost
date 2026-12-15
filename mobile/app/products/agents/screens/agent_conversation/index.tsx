// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type ReactNode} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Platform, Pressable, StyleSheet, Text, View} from 'react-native';

import AgentProviderIcon, {formatDriverLabel} from '@agents/components/agent_provider_icon';
import {goToAgentEnvironment, goToAgentThreadsList} from '@agents/screens/navigation';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import RoundedHeaderContext from '@components/rounded_header_context';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {HANDLE_HEIGHT} from '@screens/bottom_sheet';
import {bottomSheet, dismissBottomSheet} from '@screens/navigation';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import {AgentConversationContext} from './context';

import type {AgentThread} from '@agents/types';

const messages = defineMessages({
    back: {id: 'generic.back', defaultMessage: 'Back'},
    options: {id: 'agents.conversation.options', defaultMessage: 'Chat options'},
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
    title: {color: theme.centerChannelColor, ...typography('Body', 200, 'SemiBold')},
    model: {flexDirection: 'row', alignItems: 'center', gap: 5},
    subtitle: {color: changeOpacity(theme.centerChannelColor, 0.7), flexShrink: 1, ...typography('Body', 75)},
    action: {flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 52, paddingHorizontal: 8},
    label: {color: theme.centerChannelColor, ...typography('Body', 100)},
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
    const subtitle = [formatDriverLabel(thread.driver_kind), thread.model].filter(Boolean).join(' · ');

    const showOptions = usePreventDoubleTap(() => {
        const actions = [
            {label: messages.newChat, icon: 'plus', open: () => goToAgentThreadsList({openComposer: true})},
            {label: messages.settings, icon: 'cog-outline', open: () => goToAgentEnvironment()},
        ] as const;
        const renderOptions = () => (
            <View>
                {actions.map(({label, icon, open}) => (
                    <Pressable
                        key={label.id}
                        accessibilityRole='button'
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
                        <FormattedText
                            {...label}
                            style={styles.label}
                        />
                    </Pressable>
                ))}
            </View>
        );
        bottomSheet(renderOptions, [1, HANDLE_HEIGHT + (52 * actions.length) + 32]);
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
        </View>
    );
}
