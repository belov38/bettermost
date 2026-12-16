// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {BottomSheetScrollView} from '@gorhom/bottom-sheet';
import {useDatabase} from '@nozbe/watermelondb/react';
import {useFocusEffect} from 'expo-router';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {ActivityIndicator, Alert, Keyboard, Platform, Pressable, ScrollView, Text, TextInput, useWindowDimensions, View} from 'react-native';
import {KeyboardAvoidingView} from 'react-native-keyboard-controller';
import {SafeAreaView} from 'react-native-safe-area-context';

import {getAgentAccess, modeDescriptions, modeLabels} from '@agents/access_mode';
import {uploadAgentAttachments} from '@agents/actions/remote/attachments';
import {createHarnessThread, fetchHarnessProviders} from '@agents/actions/remote/harness';
import AgentProviderIcon, {formatDriverLabel} from '@agents/components/agent_provider_icon';
import ChatOptions, {type ChatOptionsValue} from '@agents/components/chat_options';
import {filterEligibleProviders} from '@agents/provider_eligibility';
import {goToAgentEnvironment} from '@agents/screens/navigation';
import harnessStore, {useHarnessState} from '@agents/store/harness_store';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {HANDLE_HEIGHT, TITLE_HEIGHT} from '@screens/bottom_sheet';
import {bottomSheet, dismissBottomSheet} from '@screens/navigation';
import {getFullErrorMessage} from '@utils/errors';
import {logError} from '@utils/log';
import {changeOpacity} from '@utils/theme';

import {AttachFiles, DraftFiles} from './draft_files';
import {getStyleSheet, ROW_HEIGHT} from './harness_composer_styles';

import type {AgentProviderInstance, AgentThread} from '@agents/types';

const messages = defineMessages({
    back: {id: 'generic.back', defaultMessage: 'Back'},
    title: {id: 'agents.threads_list.new_chat', defaultMessage: 'New chat'},
    select: {id: 'agents.chat.select_agent', defaultMessage: 'Select an agent'},
    intro: {id: 'agents.threads_list.greeting', defaultMessage: 'How can I help?'},
    placeholder: {id: 'agents.new_chat.prompt', defaultMessage: 'Describe your task…'},
    settings: {id: 'agents.conversation.settings', defaultMessage: 'Agent settings'},
    permissions: {id: 'agents.new_chat.settings', defaultMessage: 'Chat settings'},
    switch: {id: 'agents.new_chat.switch', defaultMessage: 'This agent is unavailable. Choose another agent above to continue with your draft.'},
    examples: {id: 'agents.new_chat.examples', defaultMessage: 'Describe your task and the source to use, or start with an example.'},
    payments: {id: 'agents.new_chat.payments', defaultMessage: 'Check payments'},
    paymentsPrompt: {id: 'agents.new_chat.payments_prompt', defaultMessage: 'Match the payments and invoices I provide. Flag discrepancies and possible duplicates.'},
    meeting: {id: 'agents.new_chat.meeting', defaultMessage: 'Summarize a meeting'},
    meetingPrompt: {id: 'agents.new_chat.meeting_prompt', defaultMessage: 'Summarize the meeting notes I provide. List decisions, action items, owners and deadlines.'},
    campaign: {id: 'agents.new_chat.campaign', defaultMessage: 'Plan social posts'},
    campaignPrompt: {id: 'agents.new_chat.campaign_prompt', defaultMessage: 'Plan a week of posts based on my goals and audience. Suggest a topic and format for each day.'},
    draft: {id: 'agents.new_chat.draft', defaultMessage: 'Draft'},
    startOver: {id: 'agents.new_chat.start_over', defaultMessage: 'Start over'},
    discardTitle: {id: 'agents.new_chat.discard_title', defaultMessage: 'Discard this draft?'},
    discardBody: {id: 'agents.new_chat.discard_body', defaultMessage: 'This will clear the text, selected files and chat settings.'},
    discard: {id: 'agents.new_chat.discard', defaultMessage: 'Discard draft'},
    cancel: {id: 'mobile.post.cancel', defaultMessage: 'Cancel'},
    switchTitle: {id: 'agents.new_chat.switch_title', defaultMessage: 'Switch to {agent}?'},
    switchBody: {id: 'agents.new_chat.switch_body', defaultMessage: 'When you send, this agent will receive your draft and its attachments. Permissions will stay the same.'},
    choose: {id: 'agents.new_chat.choose', defaultMessage: 'Switch agent'},
    noFiles: {id: 'agents.files.unsupported', defaultMessage: 'This agent cannot use attachments. Remove the files or switch to an agent that supports them.'},
    send: {id: 'send_message.confirm.send', defaultMessage: 'Send'},
    loading: {id: 'agents.new_chat.loading', defaultMessage: 'Checking available agents…'},
    noAgent: {id: 'agents.new_chat.none', defaultMessage: 'No agents available'},
    noConnection: {id: 'agents.new_chat.offline', defaultMessage: 'Couldn’t check available agents'},
    draftSaved: {id: 'agents.new_chat.saved', defaultMessage: 'Your draft is saved on this device until you sign out or close the app.'},
    description: {id: 'agents.new_chat.connect', defaultMessage: 'Check your AI accounts in Agent settings. To sign in, use Bettermost on the web or desktop.'},
    retry: {id: 'agents.threads_list.retry_providers', defaultMessage: 'Retry'},
    failed: {id: 'agents.chat.error_creating_channel', defaultMessage: 'Failed to start conversation. Please try again.'},
});

const EXAMPLES = [
    {id: 'payments', icon: 'table-large', prompt: messages.paymentsPrompt},
    {id: 'meeting', icon: 'notebook-outline', prompt: messages.meetingPrompt},
    {id: 'campaign', icon: 'bullhorn-outline', prompt: messages.campaignPrompt},
] as const;

const PROVIDER_KEY = 'agents.last_provider_id';

function providerLabel(provider: AgentProviderInstance) {
    return provider.display_name?.trim() || formatDriverLabel(provider.driver_kind);
}

type Props = {
    defaultRuntimeMode?: string;
    onBack: () => void;
    onCreated: (thread: AgentThread) => void;
};

const HarnessComposer = ({defaultRuntimeMode, onBack, onCreated}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const serverUrl = useServerUrl();
    const database = useDatabase();
    const {height} = useWindowDimensions();
    const {providers, providersLoaded, environment} = useHarnessState(serverUrl);
    const options = useMemo(() => filterEligibleProviders(providers), [providers]);
    const draftStore = useMemo(() => harnessStore.getChatDraft(serverUrl), [serverUrl]);
    const [draft, setDraft] = useState(draftStore.value);
    const {prompt, files = [], providerId: selectedId, sending, error} = draft;
    const [resumed, setResumed] = useState(Boolean(prompt.trim() || files.length || draft.title || draft.cwd));
    const [showOptions, setShowOptions] = useState(false);
    const [savedId, setSavedId] = useState<string>();
    const [loading, setLoading] = useState(!providersLoaded);
    const [providersError, setProvidersError] = useState<string>();
    const mounted = useRef(true);
    const input = useRef<TextInput>(null);

    // A late preference or provider refresh must never redirect an existing draft.
    const preferred = options.find((p) => p.id === (selectedId ?? savedId));
    const selected = selectedId === undefined ? (preferred ?? options[0]) : preferred;
    const hasOptions = options.length > 0;
    const canSelect = options.length > 1 || (hasOptions && !selected);
    const requested = draft.runtimeMode || defaultRuntimeMode;
    const access = getAgentAccess(selected, requested);
    const attachmentsSupported = Boolean(selected?.capabilities?.supports_attachments);
    const unsupportedFiles = files.length > 0 && !attachmentsSupported;
    const canSend = Boolean(selected && prompt.trim()) && !sending && !access.unavailable && !unsupportedFiles;
    const autonomous = !access.unavailable && access.mode === 'full-access';
    const hasDraft = Boolean(prompt.trim() || files.length || draft.title || draft.cwd);

    useEffect(() => {
        const subscription = draftStore.subscribe(setDraft);
        return () => subscription.unsubscribe();
    }, [draftStore]);

    const changePrompt = (text: string) => {
        if (!draftStore.value.sending) {
            draftStore.next({
                ...draftStore.value,
                providerId: selectedId ?? selected?.id,
                runtimeMode: requested || access.mode,
                prompt: text,
                error: undefined,
            });
        }
    };

    const saveOptions = (value: ChatOptionsValue) => {
        draftStore.next({...draftStore.value, ...value, providerId: selected?.id, error: undefined});
        setShowOptions(false);
    };

    const discard = () => {
        Alert.alert(intl.formatMessage(messages.discardTitle), intl.formatMessage(messages.discardBody), [
            {text: intl.formatMessage(messages.cancel), style: 'cancel'},
            {
                text: intl.formatMessage(messages.discard),
                style: 'destructive',
                onPress: () => {
                    if (draftStore.value === draft) {
                        draftStore.next({prompt: ''});
                        setResumed(false);
                    }
                },
            },
        ]);
    };

    const openSettings = usePreventDoubleTap(() => {
        Keyboard.dismiss();
        goToAgentEnvironment({tab: 'providers'});
    });

    const reload = useCallback(async () => {
        setLoading(true);
        const result = await fetchHarnessProviders(serverUrl);
        setProvidersError(result.error);
        setLoading(false);
    }, [serverUrl]);

    useFocusEffect(useCallback(() => {
        reload();
    }, [reload]));

    useEffect(() => {
        mounted.current = true;
        database.localStorage.get<string>(PROVIDER_KEY).
            then(setSavedId).
            catch((e) => logError('Reading agent selection', getFullErrorMessage(e)));
        return () => {
            mounted.current = false;
        };
    }, [database]);

    const choose = async (provider: AgentProviderInstance) => {
        const apply = () => {
            if (draftStore.value !== draft || !mounted.current) {
                return;
            }
            const resetAccess = !hasDraft && provider.id !== selectedId && draft.runtimeMode !== 'approval-required';
            draftStore.next({...draft, providerId: provider.id, runtimeMode: resetAccess ? undefined : draft.runtimeMode, error: undefined});
            setSavedId(provider.id);
            database.localStorage.set(PROVIDER_KEY, provider.id).
                catch((e) => logError('Saving agent selection', getFullErrorMessage(e)));
            input.current?.focus();
        };

        if (selectedId && provider.id !== selectedId && (files.length || (hasDraft && access.mode && access.mode !== 'approval-required'))) {
            await dismissBottomSheet();
            Alert.alert(
                intl.formatMessage(messages.switchTitle, {agent: providerLabel(provider)}),
                [intl.formatMessage(messages.switchBody), intl.formatMessage(access.hint)].join(' '),
                [
                    {text: intl.formatMessage(messages.cancel), style: 'cancel'},
                    {text: intl.formatMessage(messages.choose), onPress: apply},
                ],
            );
        } else {
            apply();
            dismissBottomSheet();
        }
    };

    const openPicker = usePreventDoubleTap(() => {
        Keyboard.dismiss();
        const renderOptions = () => (
            <>
                <FormattedText
                    {...messages.select}
                    style={styles.sheetTitle}
                />
                <BottomSheetScrollView>
                    {options.map((provider) => {
                        const checked = provider.id === selected?.id;
                        return (
                            <Pressable
                                key={provider.id}
                                accessibilityLabel={providerLabel(provider)}
                                accessibilityRole='radio'
                                accessibilityState={{checked}}
                                onPress={() => choose(provider)}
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
        if (!selected || !canSend || draftStore.value !== draft) {
            return;
        }

        const isCurrent = harnessStore.captureSession(serverUrl);
        draftStore.next({...draft, sending: true, error: undefined});
        let fileIds: string[] | undefined;
        if (files.length > 0) {
            const uploaded = await uploadAgentAttachments(serverUrl, files, intl, isCurrent, (index, id, channelId) => {
                const updated = draftStore.value.files?.map((file, i) => (i === index ? {...file, id, channel_id: channelId} : file));
                draftStore.next({...draftStore.value, files: updated});
            });
            if (!isCurrent()) {
                return;
            }
            if ('error' in uploaded) {
                draftStore.next({...draftStore.value, error: uploaded.error, sending: false});
                return;
            }
            fileIds = uploaded.ids;
        }
        const result = await createHarnessThread(serverUrl, {
            driver_kind: selected.driver_kind,
            provider_instance_id: selected.id,
            initial_prompt: prompt.trim(),
            ...(fileIds && {file_ids: fileIds}),
            ...(access.mode && {runtime_mode: access.mode}),
            ...(draft.title && {title: draft.title}),
            ...(draft.cwd && {cwd: draft.cwd}),
        });
        if (!isCurrent()) {
            return;
        }
        if (!result.data?.root_post_id) {
            draftStore.next({...draftStore.value, sending: false, error: result.error || intl.formatMessage(messages.failed)});
            return;
        }
        draftStore.next({prompt: ''});
        if (!mounted.current) {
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
    ) : (
        <FormattedText
            {...(canSelect ? messages.select : messages.title)}
            style={styles.title}
        />
    );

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
                <Pressable
                    accessibilityRole='button'
                    accessibilityLabel={intl.formatMessage(messages.settings)}
                    disabled={sending}
                    onPress={openSettings}
                    style={({pressed}) => [styles.iconButton, pressed && styles.pressed]}
                    testID='agent_threads_list.settings_button'
                >
                    <CompassIcon
                        name='cog-outline'
                        size={22}
                        color={theme.centerChannelColor}
                    />
                </Pressable>
            </View>
            {!hasOptions && loading && (
                <View
                    style={styles.center}
                    testID='agent_threads_list.providers_loading'
                >
                    <ActivityIndicator color={theme.buttonBg}/>
                    <FormattedText
                        {...messages.loading}
                        style={styles.description}
                    />
                </View>
            )}
            {!hasOptions && !loading && (
                <ScrollView
                    contentContainerStyle={styles.center}
                    testID='agent_threads_list.connect_provider_cta'
                >
                    <CompassIcon
                        name={providersError ? 'alert-circle-outline' : 'link-variant-off'}
                        size={36}
                        color={changeOpacity(theme.centerChannelColor, 0.64)}
                    />
                    <FormattedText
                        {...(providersError ? messages.noConnection : messages.noAgent)}
                        style={styles.greeting}
                    />
                    <Text style={styles.description}>{providersError || intl.formatMessage(messages.description)}</Text>
                    {hasDraft && (
                        <FormattedText
                            {...messages.draftSaved}
                            style={styles.description}
                        />
                    )}
                    <Pressable
                        accessibilityRole='button'
                        onPress={providersError ? reload : openSettings}
                        style={({pressed}) => [styles.action, pressed && styles.pressed]}
                        testID={providersError ? 'agent_threads_list.retry_providers_button' : 'agent_threads_list.connect_provider_button'}
                    >
                        <FormattedText
                            {...(providersError ? messages.retry : messages.settings)}
                            style={styles.actionLabel}
                        />
                    </Pressable>
                </ScrollView>
            )}
            {hasOptions && (
                <KeyboardAvoidingView
                    behavior='padding'
                    automaticOffset={true}
                    style={styles.container}
                >
                    <ScrollView
                        contentContainerStyle={styles.center}
                        keyboardShouldPersistTaps='handled'
                        keyboardDismissMode='on-drag'
                        bounces={false}
                    >
                        {!selected && (
                            <FormattedText
                                {...messages.switch}
                                style={styles.description}
                            />
                        )}
                        {selected && !prompt.trim() && (
                            <>
                                <Text
                                    accessibilityRole='header'
                                    style={styles.greeting}
                                >
                                    {intl.formatMessage(messages.intro)}
                                </Text>
                                <FormattedText
                                    {...messages.examples}
                                    style={styles.description}
                                />
                                <View style={styles.examples}>
                                    {EXAMPLES.map((example) => (
                                        <Pressable
                                            accessibilityRole='button'
                                            key={example.id}
                                            accessibilityLabel={intl.formatMessage(messages[example.id])}
                                            onPress={() => {
                                                changePrompt(intl.formatMessage(example.prompt) + '\n');
                                                input.current?.focus();
                                            }}
                                            style={({pressed}) => [styles.example, pressed && styles.pressed]}
                                            testID={`agent_threads_list.example.${example.id}`}
                                        >
                                            <CompassIcon
                                                name={example.icon}
                                                size={22}
                                                color={theme.buttonBg}
                                            />
                                            <FormattedText
                                                {...messages[example.id]}
                                                style={styles.exampleLabel}
                                            />
                                            <CompassIcon
                                                name='pencil-outline'
                                                size={16}
                                                color={changeOpacity(theme.centerChannelColor, 0.48)}
                                            />
                                        </Pressable>
                                    ))}
                                </View>
                            </>
                        )}
                    </ScrollView>
                    <View style={styles.footer}>
                        {resumed && hasDraft && !sending && (
                            <View style={styles.helper}>
                                <FormattedText
                                    {...messages.draft}
                                    style={styles.hint}
                                />
                                <Pressable
                                    accessibilityRole='button'
                                    onPress={discard}
                                    style={({pressed}) => [styles.startOver, pressed && styles.pressed]}
                                    testID='agent_threads_list.start_over'
                                >
                                    <FormattedText
                                        {...messages.startOver}
                                        style={styles.startOverLabel}
                                    />
                                </Pressable>
                            </View>
                        )}
                        {files.length > 0 && (
                            <DraftFiles
                                files={files}
                                disabled={sending}
                            />
                        )}
                        {autonomous && (
                            <FormattedText
                                {...modeDescriptions['full-access']}
                                style={styles.hint}
                            />
                        )}
                        {(Boolean(error) || access.unavailable || unsupportedFiles) && (
                            <Text
                                accessibilityRole='alert'
                                style={styles.error}
                            >
                                {error || intl.formatMessage(unsupportedFiles ? messages.noFiles : access.hint)}
                            </Text>
                        )}
                        <View style={styles.inputBar}>
                            <TextInput
                                ref={input}
                                editable={!sending}
                                multiline={true}
                                onChangeText={changePrompt}
                                placeholder={intl.formatMessage(messages.placeholder)}
                                placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.6)}
                                style={styles.input}
                                value={prompt}
                                testID='agent_threads_list.prompt_input'
                            />
                            <View style={styles.tools}>
                                {selected && attachmentsSupported && (
                                    <AttachFiles
                                        disabled={sending}
                                        files={files}
                                        providerId={selected.id}
                                        runtimeMode={requested || access.mode}
                                    />
                                )}
                                <Pressable
                                    accessibilityRole='button'
                                    accessibilityLabel={intl.formatMessage(messages.permissions)}
                                    accessibilityValue={{text: intl.formatMessage(modeLabels[access.label])}}
                                    accessibilityHint={intl.formatMessage(access.hint)}
                                    disabled={sending || !selected}
                                    onPress={() => {
                                        Keyboard.dismiss();
                                        setShowOptions(true);
                                    }}
                                    style={({pressed}) => [styles.options, pressed && styles.pressed]}
                                    testID='agent_threads_list.chat_options'
                                >
                                    <CompassIcon
                                        name={access.unavailable || autonomous ? 'shield-alert-outline' : 'shield-outline'}
                                        size={18}
                                        color={access.unavailable ? theme.errorTextColor : theme.centerChannelColor}
                                    />
                                    <FormattedText
                                        {...modeLabels[access.label]}
                                        style={styles.optionsLabel}
                                    />
                                    <CompassIcon
                                        name='chevron-down'
                                        size={15}
                                        color={theme.centerChannelColor}
                                    />
                                </Pressable>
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
                        </View>
                    </View>
                    {showOptions && selected && (
                        <ChatOptions
                            provider={selected}
                            value={{runtimeMode: requested, title: draft.title, cwd: draft.cwd}}
                            workspaceRoot={environment?.workspace_root}
                            onCancel={() => setShowOptions(false)}
                            onSave={saveOptions}
                        />
                    )}
                </KeyboardAvoidingView>
            )}
        </SafeAreaView>
    );
};

export default HarnessComposer;
