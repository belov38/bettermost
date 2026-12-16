// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useState} from 'react';
import {useIntl} from 'react-intl';
import {Pressable, Text, TextInput, View} from 'react-native';

import {
    declineHarnessSecretRequest,
    fetchHarnessSecretRequests,
    isSecureSecretTransport,
    submitHarnessSecretRequest,
} from '@agents/actions/remote/harness';
import {TOUCH_TARGET_SIZE} from '@agents/constants';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import type {AgentSecretRequest, AgentSecretRequestState} from '@agents/types';

export type SecretRequestCardProps = {
    request: AgentSecretRequest;
    onSettled?: (requestId: string, state: AgentSecretRequestState) => void;
};

export type SecretRequestCardListProps = {
    threadId: string;
    runId?: string;
    active: boolean;
    enabled: boolean;
};

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    card: {
        marginTop: 8,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: changeOpacity(theme.buttonBg, 0.28),
        backgroundColor: changeOpacity(theme.buttonBg, 0.05),
        gap: 8,
    },
    cardSettled: {
        borderColor: changeOpacity(theme.centerChannelColor, 0.14),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    titleRow: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    title: {
        flex: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    badge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 10,
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.16),
    },
    badgeMuted: {
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.1),
    },
    badgeText: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 50, 'SemiBold'),
    },
    description: {
        color: changeOpacity(theme.centerChannelColor, 0.78),
        ...golosTypography('Body', 75),
    },
    fieldLabel: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    hint: {
        color: changeOpacity(theme.centerChannelColor, 0.6),
        ...golosTypography('Body', 50),
    },
    inputRow: {
        flexDirection: 'row',
        alignItems: 'center',
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        borderRadius: 6,
        backgroundColor: theme.centerChannelBg,
        paddingRight: 6,
    },
    input: {
        flex: 1,
        color: theme.centerChannelColor,
        paddingHorizontal: 10,
        paddingVertical: 8,
        minHeight: TOUCH_TARGET_SIZE - 6,
        ...golosTypography('Body', 100),
    },
    eyeButton: {
        padding: 8,
    },
    actionsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
        marginTop: 2,
    },
    primaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: theme.buttonBg,
        borderRadius: 6,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE - 8,
    },
    primaryButtonText: {
        color: theme.buttonColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    secondaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        borderRadius: 6,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE - 8,
    },
    secondaryButtonText: {
        color: changeOpacity(theme.centerChannelColor, 0.8),
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    buttonDisabled: {
        opacity: 0.5,
    },
    errorText: {
        color: theme.errorTextColor,
        ...golosTypography('Body', 75),
    },
}));

export const SecretRequestCard: React.FC<SecretRequestCardProps> = ({
    request,
    onSettled,
}) => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const styles = getStyleSheet(theme);

    const [localState, setLocalState] = useState<AgentSecretRequestState>(request.state);
    const [secretValue, setSecretValue] = useState('');
    const [revealed, setRevealed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);

    const secureTransport = isSecureSecretTransport(serverUrl);
    const isPending = localState === 'pending';

    // Sync external state transitions and scrub draft whenever the request settles
    useEffect(() => {
        if (request.state !== 'pending' && localState === 'pending') {
            setLocalState(request.state);
            setSecretValue('');
            setRevealed(false);
        }
    }, [localState, request.state]);

    // Auto-expire and scrub draft when expires_at elapses
    useEffect(() => {
        if (localState !== 'pending' || !request.expires_at || request.expires_at <= 0) {
            return undefined;
        }
        const remainingMs = request.expires_at - Date.now();
        if (remainingMs <= 0) {
            setLocalState('expired');
            setSecretValue('');
            setRevealed(false);
            onSettled?.(request.id, 'expired');
            return undefined;
        }
        const timer = setTimeout(() => {
            setLocalState('expired');
            setSecretValue('');
            setRevealed(false);
            onSettled?.(request.id, 'expired');
        }, remainingMs);
        return () => clearTimeout(timer);
    }, [localState, onSettled, request.expires_at, request.id]);

    // Scrub draft from state on unmount
    useEffect(() => {
        return () => {
            setSecretValue('');
        };
    }, []);

    const handleSave = async () => {
        // Preserve exact characters (do NOT trim — secrets may have leading/trailing spaces)
        if (secretValue.length === 0) {
            setErrorText(intl.formatMessage({
                id: 'agents.secret_request.empty_error',
                defaultMessage: 'Enter a secret value before saving.',
            }));
            return;
        }
        setSubmitting(true);
        setErrorText(null);
        const valueToSend = secretValue;
        const res = await submitHarnessSecretRequest(serverUrl, request.id, valueToSend);
        setSubmitting(false);
        if (res.error) {
            setErrorText(res.error);
            return;
        }
        setSecretValue('');
        setRevealed(false);
        setLocalState('submitted');
        onSettled?.(request.id, 'submitted');
    };

    const handleDecline = async () => {
        setSecretValue('');
        setRevealed(false);
        setSubmitting(true);
        setErrorText(null);
        const res = await declineHarnessSecretRequest(serverUrl, request.id);
        setSubmitting(false);
        if (res.error) {
            setErrorText(res.error);
            return;
        }
        setLocalState('declined');
        onSettled?.(request.id, 'declined');
    };

    let settledLabel = intl.formatMessage({id: 'agents.secret_request.canceled', defaultMessage: 'Declined'});
    if (localState === 'submitted') {
        settledLabel = intl.formatMessage({id: 'agents.secret_request.saved', defaultMessage: 'Secret submitted'});
    } else if (localState === 'expired') {
        settledLabel = intl.formatMessage({id: 'agents.secret_request.expired', defaultMessage: 'Expired'});
    }

    const titleText = request.title || intl.formatMessage(
        {id: 'agents.secret_request.title', defaultMessage: 'Workspace secret requested: {name}'},
        {name: request.secret_name || 'WORKSPACE_SECRET'},
    );

    return (
        <View
            style={[styles.card, !isPending && styles.cardSettled]}
            testID={`agents.secret_request.card.${request.id}`}
        >
            <View style={styles.header}>
                <View style={styles.titleRow}>
                    <CompassIcon
                        name='key-variant'
                        size={16}
                        color={isPending ? theme.buttonBg : changeOpacity(theme.centerChannelColor, 0.64)}
                    />
                    <Text
                        style={styles.title}
                        numberOfLines={2}
                    >
                        {titleText}
                    </Text>
                </View>
                {!isPending && (
                    <View
                        style={[styles.badge, localState !== 'submitted' && styles.badgeMuted]}
                        testID={`agents.secret_request.status.${request.id}`}
                    >
                        <Text style={styles.badgeText}>{settledLabel}</Text>
                    </View>
                )}
            </View>

            {Boolean(request.description) && (
                <Text style={styles.description}>{request.description}</Text>
            )}

            {isPending && !secureTransport && (
                <Text
                    style={styles.errorText}
                    testID={`agents.secret_request.insecure.${request.id}`}
                >
                    {intl.formatMessage({
                        id: 'agents.secret_request.https_required',
                        defaultMessage: 'A secure HTTPS connection is required to submit secrets.',
                    })}
                </Text>
            )}

            {isPending && secureTransport && (
                <>
                    {Boolean(request.field_label) && (
                        <Text style={styles.fieldLabel}>{request.field_label}</Text>
                    )}
                    <View style={styles.inputRow}>
                        <TextInput
                            style={styles.input}
                            value={secretValue}
                            onChangeText={(text) => {
                                setSecretValue(text);
                                if (errorText) {
                                    setErrorText(null);
                                }
                            }}
                            accessibilityLabel={request.field_label || titleText}
                            secureTextEntry={!revealed}
                            autoComplete='off'
                            autoCapitalize='none'
                            autoCorrect={false}
                            editable={!submitting}
                            placeholder={request.placeholder || intl.formatMessage(
                                {id: 'agents.secret_request.placeholder', defaultMessage: 'Enter value for {name}'},
                                {name: request.secret_name || 'secret'},
                            )}
                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                            testID={`agents.secret_request.input.${request.id}`}
                        />
                        <Pressable
                            onPress={() => setRevealed((v) => !v)}
                            accessibilityRole='button'
                            accessibilityLabel={revealed ? intl.formatMessage({id: 'agents.secret_request.hide', defaultMessage: 'Hide key'}) : intl.formatMessage({id: 'agents.secret_request.show', defaultMessage: 'Show key'})}
                            style={styles.eyeButton}
                            testID={`agents.secret_request.reveal.${request.id}`}
                        >
                            <CompassIcon
                                name={revealed ? 'eye-off-outline' : 'eye-outline'}
                                size={18}
                                color={changeOpacity(theme.centerChannelColor, 0.64)}
                            />
                        </Pressable>
                    </View>

                    <Text style={styles.hint}>
                        {intl.formatMessage({
                            id: 'agents.secret_request.hint',
                            defaultMessage: 'Sent securely over HTTPS — never posted to chat or shown to the model.',
                        })}
                    </Text>

                    <View style={styles.actionsRow}>
                        <Pressable
                            disabled={submitting || secretValue.length === 0}
                            onPress={handleSave}
                            style={({pressed}) => [
                                styles.primaryButton,
                                (submitting || secretValue.length === 0) && styles.buttonDisabled,
                                pressed && {opacity: 0.72},
                            ]}
                            testID={`agents.secret_request.save.${request.id}`}
                        >
                            <CompassIcon
                                name='lock-outline'
                                size={14}
                                color={theme.buttonColor}
                            />
                            <FormattedText
                                id='agents.secret_request.save_continue'
                                defaultMessage='Submit securely'
                                style={styles.primaryButtonText}
                            />
                        </Pressable>
                        <Pressable
                            disabled={submitting}
                            onPress={handleDecline}
                            style={({pressed}) => [
                                styles.secondaryButton,
                                submitting && styles.buttonDisabled,
                                pressed && {opacity: 0.72},
                            ]}
                            testID={`agents.secret_request.cancel.${request.id}`}
                        >
                            <FormattedText
                                id='agents.secret_request.decline'
                                defaultMessage='Decline'
                                style={styles.secondaryButtonText}
                            />
                        </Pressable>
                    </View>
                </>
            )}

            {Boolean(errorText) && (
                <Text
                    style={styles.errorText}
                    testID={`agents.secret_request.error.${request.id}`}
                >
                    {errorText}
                </Text>
            )}
        </View>
    );
};

function mergeSecretRequests(prev: AgentSecretRequest[], incoming: AgentSecretRequest[]): AgentSecretRequest[] {
    const incomingIds = new Set<string>();
    for (const item of incoming) {
        incomingIds.add(item.id);
    }
    const merged: AgentSecretRequest[] = [...incoming];
    for (const item of prev) {
        if (!incomingIds.has(item.id) && item.state !== 'pending') {
            merged.push(item);
        }
    }
    return merged;
}

function updateRequestState(prev: AgentSecretRequest[], requestId: string, state: AgentSecretRequestState): AgentSecretRequest[] {
    return prev.map((r) => (r.id === requestId ? {...r, state} : r));
}

export const SecretRequestCardList: React.FC<SecretRequestCardListProps> = ({
    threadId,
    runId,
    active,
    enabled,
}) => {
    const serverUrl = useServerUrl();
    const [requests, setRequests] = useState<AgentSecretRequest[]>([]);

    const poll = useCallback(async () => {
        if (!enabled || !threadId || !serverUrl) {
            return;
        }
        const res = await fetchHarnessSecretRequests(serverUrl, threadId);
        if (res.data) {
            const incoming = runId ? res.data.filter((r) => r.run_id === runId) : res.data;
            setRequests((prev) => mergeSecretRequests(prev, incoming));
        }
    }, [enabled, runId, serverUrl, threadId]);

    useEffect(() => {
        if (!enabled || !threadId) {
            setRequests([]);
            return undefined;
        }
        poll();
        if (!active) {
            return undefined;
        }
        const interval = setInterval(poll, 3000);
        return () => clearInterval(interval);
    }, [active, enabled, poll, threadId]);

    const handleSettled = useCallback((requestId: string, state: AgentSecretRequestState) => {
        setRequests((prev) => updateRequestState(prev, requestId, state));
    }, []);

    if (!enabled || requests.length === 0) {
        return null;
    }

    return (
        <>
            {requests.map((req) => (
                <SecretRequestCard
                    key={req.id}
                    request={req}
                    onSettled={handleSettled}
                />
            ))}
        </>
    );
};

export default SecretRequestCard;
