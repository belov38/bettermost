// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {BottomSheetScrollView} from '@gorhom/bottom-sheet';
import {useDatabase} from '@nozbe/watermelondb/react';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {ActivityIndicator, Keyboard, Platform, Pressable, ScrollView, Text, TextInput, useWindowDimensions, View} from 'react-native';
import {KeyboardAvoidingView} from 'react-native-keyboard-controller';
import {SafeAreaView} from 'react-native-safe-area-context';

import {createHarnessThread, fetchHarnessProviders} from '@agents/actions/remote/harness';
import AgentProviderIcon, {formatDriverLabel} from '@agents/components/agent_provider_icon';
import {filterEligibleProviders} from '@agents/provider_eligibility';
import {goToAgentEnvironment} from '@agents/screens/navigation';
import {useHarnessState} from '@agents/store/harness_store';
import CompassIcon from '@components/compass_icon';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {HANDLE_HEIGHT, TITLE_HEIGHT} from '@screens/bottom_sheet';
import {bottomSheet, dismissBottomSheet} from '@screens/navigation';
import {getFullErrorMessage} from '@utils/errors';
import {logError} from '@utils/log';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentProviderInstance, AgentThread} from '@agents/types';

const messages = defineMessages({
    back: {id: 'generic.back', defaultMessage: 'Back'},
    title: {id: 'agents.threads_list.new_chat', defaultMessage: 'New chat'},
    select: {id: 'agents.chat.select_agent', defaultMessage: 'Select an agent'},
    intro: {id: 'agents.threads_list.greeting', defaultMessage: 'How can I help?'},
    placeholder: {id: 'agents.threads_list.message', defaultMessage: 'Write a message…'},
    send: {id: 'send_message.confirm.send', defaultMessage: 'Send'},
    loading: {id: 'agents.threads_list.loading_providers', defaultMessage: 'Checking available providers…'},
    connect: {id: 'agents.threads_list.connect_provider', defaultMessage: 'Connect a provider'},
    description: {id: 'agents.threads_list.connect_provider_description', defaultMessage: 'Connect a provider in Agent Settings to start a new chat.'},
    retry: {id: 'agents.threads_list.retry_providers', defaultMessage: 'Retry'},
    failed: {id: 'agents.chat.error_creating_channel', defaultMessage: 'Failed to start conversation. Please try again.'},
});

const PROVIDER_KEY = 'agents.last_provider_id';
const ROW_HEIGHT = 56;
const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 52,
        paddingLeft: 8,
        paddingRight: 52,
    },
    iconButton: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerCenter: {
        flex: 1,
        alignItems: 'center',
    },
    selector: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minHeight: 44,
        paddingHorizontal: 8,
    },
    title: {
        flexShrink: 1,
        color: theme.centerChannelColor,
        ...typography('Body', 200, 'SemiBold'),
    },
    sheetTitle: {
        minHeight: TITLE_HEIGHT,
        color: theme.centerChannelColor,
        ...typography('Heading', 300),
    },
    option: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: ROW_HEIGHT,
    },
    optionName: {
        flex: 1,
        color: theme.centerChannelColor,
        ...typography('Body', 200),
    },
    center: {
        flexGrow: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
        gap: 16,
    },
    greeting: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...typography('Heading', 500, 'SemiBold'),
    },
    description: {
        color: changeOpacity(theme.centerChannelColor, 0.76),
        textAlign: 'center',
        ...typography('Body', 100),
    },
    action: {
        backgroundColor: theme.buttonBg,
        borderRadius: 24,
        paddingHorizontal: 20,
        paddingVertical: 12,
    },
    actionLabel: {
        color: theme.buttonColor,
        ...typography('Body', 100, 'SemiBold'),
    },
    inputBar: {
        flexDirection: 'row',
        alignItems: 'flex-end',
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.07),
        borderRadius: 26,
        marginHorizontal: 16,
        marginVertical: 12,
        padding: 4,
        paddingLeft: 16,
        gap: 8,
    },
    input: {
        flex: 1,
        minHeight: 44,
        maxHeight: 144,
        color: theme.centerChannelColor,
        paddingVertical: 10,
        ...typography('Body', 100),
    },
    send: {
        width: 36,
        height: 36,
        margin: 4,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.buttonBg,
    },
    disabled: {
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.1),
    },
    pressed: {
        opacity: 0.72,
    },
    error: {
        marginHorizontal: 16,
        color: theme.errorTextColor,
        ...typography('Body', 100),
    },
}));

function providerLabel(provider: AgentProviderInstance) {
    return provider.display_name?.trim() || formatDriverLabel(provider.driver_kind);
}

type Props = {
    onBack: () => void;
    onCreated: (thread: AgentThread) => void;
};

const HarnessComposer = ({onBack, onCreated}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const serverUrl = useServerUrl();
    const database = useDatabase();
    const {height} = useWindowDimensions();
    const {providers, providersLoaded} = useHarnessState(serverUrl);
    const options = useMemo(() => filterEligibleProviders(providers), [providers]);
    const [selectedId, setSelectedId] = useState<string>();
    const [savedId, setSavedId] = useState<string>();
    const [loading, setLoading] = useState(!providersLoaded);
    const [providersError, setProvidersError] = useState<string>();
    const [prompt, setPrompt] = useState('');
    const [error, setError] = useState<string>();
    const [sending, setSending] = useState(false);
    const mounted = useRef(true);
    const input = useRef<TextInput>(null);

    // A late preference or provider refresh must never redirect an existing draft.
    const preferred = options.find((p) => p.id === (selectedId ?? savedId));
    const selected = selectedId === undefined ? (preferred ?? options[0]) : preferred;
    const hasOptions = options.length > 0;
    const canSelect = options.length > 1 || (hasOptions && !selected);
    const canSend = Boolean(selected && prompt.trim()) && !sending;

    const changePrompt = (text: string) => {
        if (text && selectedId === undefined && selected) {
            setSelectedId(selected.id);
        }
        setPrompt(text);
    };

    const reload = useCallback(async () => {
        setLoading(true);
        const result = await fetchHarnessProviders(serverUrl);
        setProvidersError(result.error);
        setLoading(false);
    }, [serverUrl]);

    useEffect(() => {
        mounted.current = true;
        reload();
        database.localStorage.get<string>(PROVIDER_KEY).
            then(setSavedId).
            catch((e) => logError('Reading agent selection', getFullErrorMessage(e)));
        return () => {
            mounted.current = false;
        };
    }, [database, reload]);

    const choose = async (id: string) => {
        setSelectedId(id);
        setError(undefined);
        database.localStorage.set(PROVIDER_KEY, id).
            catch((e) => logError('Saving agent selection', getFullErrorMessage(e)));
        await dismissBottomSheet();
        input.current?.focus();
    };

    const openPicker = usePreventDoubleTap(() => {
        Keyboard.dismiss();
        const renderOptions = () => (
            <>
                <Text style={styles.sheetTitle}>{intl.formatMessage(messages.select)}</Text>
                <BottomSheetScrollView>
                    {options.map((provider) => {
                        const checked = provider.id === selected?.id;
                        return (
                            <Pressable
                                key={provider.id}
                                accessibilityLabel={providerLabel(provider)}
                                accessibilityRole='radio'
                                accessibilityState={{checked}}
                                onPress={() => choose(provider.id)}
                                style={({pressed}) => [styles.option, pressed && styles.pressed]}
                                testID={`agent_threads_list.driver.${provider.driver_kind}`}
                            >
                                <AgentProviderIcon
                                    driverKind={provider.driver_kind}
                                    size={24}
                                    color={theme.centerChannelColor}
                                />
                                <Text style={styles.optionName}>{providerLabel(provider)}</Text>
                                {checked && (
                                    <CompassIcon
                                        name='check'
                                        size={22}
                                        color={theme.buttonBg}
                                    />
                                )}
                            </Pressable>
                        );
                    })}
                </BottomSheetScrollView>
            </>
        );
        const sheetHeight = (ROW_HEIGHT * options.length) + HANDLE_HEIGHT + TITLE_HEIGHT + 36;
        bottomSheet(renderOptions, [1, Math.min(height * 0.8, sheetHeight)]);
    });

    const send = async () => {
        if (!selected || !canSend) {
            return;
        }

        setSending(true);
        setError(undefined);
        const result = await createHarnessThread(serverUrl, {
            driver_kind: selected.driver_kind,
            provider_instance_id: selected.id,
            initial_prompt: prompt.trim(),
        });
        if (!mounted.current) {
            return;
        }
        if (!result.data?.root_post_id) {
            setError(result.error || intl.formatMessage(messages.failed));
            setSending(false);
            return;
        }
        Keyboard.dismiss();
        onCreated(result.data);
    };

    const title = selected ? (
        <>
            <AgentProviderIcon
                driverKind={selected.driver_kind}
                size={21}
                color={theme.centerChannelColor}
            />
            <Text
                style={styles.title}
                numberOfLines={1}
            >
                {providerLabel(selected)}
            </Text>
        </>
    ) : <Text style={styles.title}>{intl.formatMessage(canSelect ? messages.select : messages.title)}</Text>;

    return (
        <SafeAreaView
            style={styles.container}
            testID='agent_threads_list.new_chat_composer'
        >
            <View style={styles.header}>
                <Pressable
                    accessibilityRole='button'
                    accessibilityLabel={intl.formatMessage(messages.back)}
                    onPress={onBack}
                    style={({pressed}) => [styles.iconButton, pressed && styles.pressed]}
                    testID='agent_threads_list.back_button'
                >
                    <CompassIcon
                        name={Platform.OS === 'ios' ? 'arrow-back-ios' : 'arrow-left'}
                        size={22}
                        color={theme.centerChannelColor}
                    />
                </Pressable>
                <View style={styles.headerCenter}>
                    {canSelect ? (
                        <Pressable
                            accessibilityRole='button'
                            accessibilityLabel={selected ? providerLabel(selected) : intl.formatMessage(messages.select)}
                            accessibilityHint={intl.formatMessage(messages.select)}
                            disabled={sending}
                            onPress={openPicker}
                            style={({pressed}) => [styles.selector, pressed && styles.pressed]}
                            testID='agent_threads_list.provider_picker'
                        >
                            {title}
                            <CompassIcon
                                name='chevron-down'
                                size={16}
                                color={theme.centerChannelColor}
                            />
                        </Pressable>
                    ) : (
                        <View style={styles.selector}>{title}</View>
                    )}
                </View>
            </View>
            {!hasOptions && loading && (
                <View
                    style={styles.center}
                    testID='agent_threads_list.providers_loading'
                >
                    <ActivityIndicator color={theme.buttonBg}/>
                    <Text style={styles.description}>{intl.formatMessage(messages.loading)}</Text>
                </View>
            )}
            {!hasOptions && !loading && (
                <View
                    style={styles.center}
                    testID='agent_threads_list.connect_provider_cta'
                >
                    <Text style={styles.description}>{providersError || intl.formatMessage(messages.description)}</Text>
                    <Pressable
                        accessibilityRole='button'
                        onPress={providersError ? reload : () => goToAgentEnvironment({tab: 'providers'})}
                        style={({pressed}) => [styles.action, pressed && styles.pressed]}
                        testID={providersError ? 'agent_threads_list.retry_providers_button' : 'agent_threads_list.connect_provider_button'}
                    >
                        <Text style={styles.actionLabel}>{intl.formatMessage(providersError ? messages.retry : messages.connect)}</Text>
                    </Pressable>
                </View>
            )}
            {hasOptions && (
                <KeyboardAvoidingView
                    behavior='padding'
                    automaticOffset={true}
                    style={styles.container}
                >
                    <ScrollView
                        contentContainerStyle={styles.center}
                        keyboardShouldPersistTaps='never'
                        bounces={false}
                    >
                        {selected && (
                            <AgentProviderIcon
                                driverKind={selected.driver_kind}
                                size={48}
                                color={theme.centerChannelColor}
                            />
                        )}
                        <Text style={styles.greeting}>{intl.formatMessage(selected ? messages.intro : messages.select)}</Text>
                    </ScrollView>
                    {Boolean(error) && (
                        <Text
                            accessibilityRole='alert'
                            style={styles.error}
                        >
                            {error}
                        </Text>
                    )}
                    <View style={styles.inputBar}>
                        <TextInput
                            ref={input}
                            autoFocus={true}
                            editable={!sending}
                            multiline={true}
                            onChangeText={changePrompt}
                            placeholder={intl.formatMessage(messages.placeholder)}
                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.6)}
                            style={styles.input}
                            value={prompt}
                            testID='agent_threads_list.prompt_input'
                        />
                        <Pressable
                            accessibilityRole='button'
                            accessibilityLabel={intl.formatMessage(messages.send)}
                            disabled={!canSend}
                            hitSlop={4}
                            onPress={send}
                            style={({pressed}) => [styles.send, !canSend && !sending && styles.disabled, pressed && styles.pressed]}
                            testID='agent_threads_list.start_chat_button'
                        >
                            {sending ? (
                                <ActivityIndicator color={theme.buttonColor}/>
                            ) : (
                                <CompassIcon
                                    name='arrow-up'
                                    size={22}
                                    color={canSend ? theme.buttonColor : changeOpacity(theme.centerChannelColor, 0.56)}
                                />
                            )}
                        </Pressable>
                    </View>
                </KeyboardAvoidingView>
            )}
        </SafeAreaView>
    );
};

export default HarnessComposer;
