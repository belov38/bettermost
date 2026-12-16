// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Pressable, Text, View} from 'react-native';

import AgentProviderIcon, {formatDriverLabel} from '@agents/components/agent_provider_icon';
import {getProviderEligibility} from '@agents/provider_eligibility';
import {goToAgentSchedules, goToAgentThreadsList} from '@agents/screens/navigation';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import type {AgentDriverKind, AgentProviderInstance, ProviderUsageLimitsSnapshot} from '@agents/types';

export const settingsTitles = defineMessages({
    providers: {id: 'agents.conversation.settings', defaultMessage: 'Agent settings'},
    secrets: {id: 'agents.settings.keys', defaultMessage: 'Access keys'},
    environment: {id: 'agents.settings.workspace', defaultMessage: 'Agent workspace'},
    threads: {id: 'agents.home_section.view_all', defaultMessage: 'All agent chats'},
    schedules: {id: 'agents.settings.schedules', defaultMessage: 'Scheduled tasks'},
});

const messages = defineMessages({
    heading: {id: 'agents.settings.accounts', defaultMessage: 'AI accounts'},
    refresh: {id: 'agents.settings.check', defaultMessage: 'Check status'},
    checking: {id: 'agents.settings.checking', defaultMessage: 'Checking…'},
    empty: {id: 'agents.settings.empty', defaultMessage: 'No AI accounts found. Check with your administrator to see which agents you can use.'},
    signIn: {id: 'agents.settings.sign_in', defaultMessage: 'To sign in or add an AI account, open Agent settings in Bettermost on the web or desktop.'},
    tools: {id: 'agents.settings.tools', defaultMessage: 'Work apps'},
    toolsHint: {id: 'agents.settings.tools_hint', defaultMessage: 'An AI account does not automatically give the agent access to work apps. Ask your administrator which services are available.'},
    advanced: {id: 'agents.settings.advanced', defaultMessage: 'Advanced'},
    models: {id: 'agents.settings.models', defaultMessage: 'Available models'},
    version: {id: 'agents.settings.version', defaultMessage: 'Version {version}'},
});

const statuses = defineMessages({
    eligible: {id: 'agents.settings.ready', defaultMessage: 'Ready to use'},
    disabled: {id: 'agents.settings.disabled', defaultMessage: 'Disabled'},
    installing: {id: 'agents.harness.providers.status.installing', defaultMessage: 'Installing…'},
    unavailable: {id: 'agents.settings.unavailable', defaultMessage: 'Unavailable'},
    error: {id: 'agents.settings.error', defaultMessage: 'Connection failed'},
    unauthenticated: {id: 'agents.settings.unauthenticated', defaultMessage: 'Sign in required'},
    auth_error: {id: 'agents.settings.auth_error', defaultMessage: 'Sign-in failed'},
    no_models: {id: 'agents.settings.no_models', defaultMessage: 'No models available'},
    unknown: {id: 'agents.settings.unknown', defaultMessage: 'Status unknown'},
    missing: {id: 'agents.settings.missing', defaultMessage: 'Account not found'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    content: {gap: 18},
    group: {gap: 6},
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    title: {
        flexShrink: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Body', 200, 'SemiBold'),
    },
    check: {
        marginLeft: 'auto',
        justifyContent: 'center',
        minHeight: 44,
    },
    link: {
        color: theme.linkColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    list: {
        paddingHorizontal: 14,
        borderRadius: 16,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.045),
    },
    divider: {
        borderTopWidth: 1,
        borderTopColor: changeOpacity(theme.centerChannelColor, 0.09),
    },
    account: {
        flexDirection: 'row',
        gap: 12,
        alignItems: 'center',
        minHeight: 56,
        paddingVertical: 12,
    },
    copy: {flex: 1, gap: 2},
    label: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    hint: {
        color: changeOpacity(theme.centerChannelColor, 0.74),
        ...golosTypography('Body', 75),
    },
    status: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    dot: {
        width: 7,
        height: 7,
        borderRadius: 4,
        backgroundColor: theme.awayIndicator,
    },
    ready: {backgroundColor: theme.onlineIndicator},
    details: {
        gap: 8,
        paddingBottom: 14,
    },
    navigation: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: 54,
        paddingVertical: 10,
    },
    pressed: {opacity: 0.7},
}));

type Props = {
    providers: AgentProviderInstance[];
    checking: boolean;
    onCheck: () => void;
    onOpen: (key: 'environment' | 'secrets') => void;
    renderUsage: (driver: AgentDriverKind, usage?: ProviderUsageLimitsSnapshot) => React.ReactNode;
};

const AgentConnections = ({providers, checking, onCheck, onOpen, renderUsage}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const [expanded, setExpanded] = useState<string[]>([]);
    const toggle = (id: string) => {
        setExpanded((previous) => (previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]));
    };
    const eligible = providers.some((provider) => getProviderEligibility(provider).eligible);
    const openChats = usePreventDoubleTap(() => goToAgentThreadsList());
    const openSchedules = usePreventDoubleTap(() => goToAgentSchedules());
    const links = [
        {key: 'threads', icon: 'forum-outline', onPress: openChats},
        {key: 'schedules', icon: 'calendar-outline', onPress: openSchedules},
        {key: 'secrets', icon: 'key-variant', onPress: () => onOpen('secrets')},
        {key: 'environment', icon: 'tune', onPress: () => onOpen('environment')},
    ] as const;
    const renderLink = (link: typeof links[number], index: number) => (
        <Pressable
            accessibilityLabel={intl.formatMessage(settingsTitles[link.key])}
            accessibilityRole='button'
            key={link.key}
            onPress={link.onPress}
            style={({pressed}) => [styles.navigation, index > 0 && styles.divider, pressed && styles.pressed]}
            testID={`agent_environment.tab.${link.key}`}
        >
            <CompassIcon
                name={link.icon}
                color={theme.centerChannelColor}
                size={20}
            />
            <FormattedText
                {...settingsTitles[link.key]}
                style={[styles.label, styles.copy]}
            />
            <CompassIcon
                name='chevron-right'
                color={changeOpacity(theme.centerChannelColor, 0.56)}
                size={20}
            />
        </Pressable>
    );

    return (
        <View
            style={styles.content}
            testID='agent_environment.tab.providers'
        >
            <View style={styles.group}>
                <View style={styles.header}>
                    <Text
                        accessibilityRole='header'
                        style={styles.title}
                    >
                        {intl.formatMessage(messages.heading)}
                    </Text>
                    <Pressable
                        accessibilityRole='button'
                        disabled={checking}
                        onPress={onCheck}
                        style={({pressed}) => [styles.check, pressed && styles.pressed]}
                        testID='agent_environment.providers.probe_button'
                    >
                        <FormattedText
                            {...(checking ? messages.checking : messages.refresh)}
                            style={styles.link}
                        />
                    </Pressable>
                </View>
                {providers.length === 0 ? (
                    <FormattedText
                        {...messages.empty}
                        style={styles.hint}
                    />
                ) : (
                    <View style={styles.list}>
                        {providers.map((provider, index) => {
                            const state = getProviderEligibility(provider);
                            const name = provider.display_name?.trim() || formatDriverLabel(provider.driver_kind);
                            const status = intl.formatMessage(statuses[state.reason]);
                            const isExpanded = expanded.includes(provider.id);
                            const hasDetails = Boolean(provider.version || provider.models?.length || provider.usage_limits);
                            return (
                                <View
                                    key={provider.id}
                                    style={index > 0 && styles.divider}
                                    testID={`agent_environment.provider.${provider.driver_kind}`}
                                >
                                    <Pressable
                                        accessibilityRole={hasDetails ? 'button' : 'text'}
                                        accessibilityLabel={`${name}, ${status}`}
                                        accessibilityState={hasDetails ? {expanded: isExpanded} : undefined}
                                        disabled={!hasDetails}
                                        onPress={() => toggle(provider.id)}
                                        style={({pressed}) => [styles.account, pressed && styles.pressed]}
                                        testID={`agent_environment.account.${provider.id}`}
                                    >
                                        <AgentProviderIcon
                                            driverKind={provider.driver_kind}
                                            size={24}
                                            color={theme.centerChannelColor}
                                        />
                                        <View style={styles.copy}>
                                            <Text style={styles.label}>{name}</Text>
                                            <View style={styles.status}>
                                                <View style={[styles.dot, state.eligible && styles.ready]}/>
                                                <Text style={styles.hint}>{status}</Text>
                                            </View>
                                        </View>
                                        {hasDetails && (
                                            <CompassIcon
                                                name={isExpanded ? 'chevron-up' : 'chevron-down'}
                                                size={18}
                                                color={changeOpacity(theme.centerChannelColor, 0.56)}
                                            />
                                        )}
                                    </Pressable>
                                    {isExpanded && hasDetails && (
                                        <View style={styles.details}>
                                            {Boolean(provider.models?.length) && (
                                                <>
                                                    <FormattedText
                                                        {...messages.models}
                                                        style={styles.label}
                                                    />
                                                    <Text style={styles.hint}>{provider.models.map((model) => model.display_name || model.id).join(', ')}</Text>
                                                </>
                                            )}
                                            {Boolean(provider.version) && <Text style={styles.hint}>{intl.formatMessage(messages.version, {version: provider.version})}</Text>}
                                            {renderUsage(provider.driver_kind, provider.usage_limits)}
                                        </View>
                                    )}
                                </View>
                            );
                        })}
                    </View>
                )}
                {(!eligible || providers.some((p) => p.auth_status === 'unauthenticated' || p.auth_status === 'error')) &&
                    <FormattedText
                        {...messages.signIn}
                        style={styles.hint}
                    />
                }
            </View>
            <View style={styles.list}>{links.slice(0, 2).map(renderLink)}</View>
            <View style={styles.group}>
                <Text
                    accessibilityRole='header'
                    style={styles.title}
                >
                    {intl.formatMessage(messages.tools)}
                </Text>
                <FormattedText
                    {...messages.toolsHint}
                    style={styles.hint}
                />
            </View>
            <View style={styles.group}>
                <Text
                    accessibilityRole='header'
                    style={styles.title}
                >
                    {intl.formatMessage(messages.advanced)}
                </Text>
                <View style={styles.list}>{links.slice(2).map(renderLink)}</View>
            </View>
        </View>
    );
};

export default AgentConnections;
