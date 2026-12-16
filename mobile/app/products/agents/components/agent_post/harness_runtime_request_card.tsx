// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Alert, Pressable, Text, TextInput, View} from 'react-native';

import {TOUCH_TARGET_SIZE} from '@agents/constants';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import ActionDetails from './action_details';
import {canApproveChat, getActionSummary} from './action_summary';
import {extractQuestionsFromRequest, getSelectedLabels} from './runtime_questions';

import type {AgentRuntimeRequest, AgentRuntimeRequestDecisionStatus} from '@agents/types';

const states = defineMessages({
    approved: {id: 'agents.request.approved', defaultMessage: 'Approved'},
    answered: {id: 'agents.request.answered', defaultMessage: 'Answered'},
    rejected: {id: 'agents.request.rejected', defaultMessage: 'Declined'},
    expired: {id: 'agents.request.expired', defaultMessage: 'Expired'},
    cancelled: {id: 'agents.request.cancelled', defaultMessage: 'Cancelled'},
    pending: {id: 'agents.harness.request.approval', defaultMessage: 'Approval required'},
});

const messages = defineMessages({
    approval: {id: 'agents.harness.request.approval', defaultMessage: 'Approval required'},
    user_input: {id: 'agents.harness.request.user_input', defaultMessage: 'Agent needs your input'},
    plan_review: {id: 'agents.harness.request.plan_review', defaultMessage: 'Review the plan'},
    approve: {id: 'agents.harness.request.approve', defaultMessage: 'Allow once'},
    approvePlan: {id: 'agents.request.approve_plan', defaultMessage: 'Approve plan'},
    session: {id: 'agents.harness.request.allow_thread', defaultMessage: 'Allow in this chat'},
    sessionTitle: {id: 'agents.request.session_title', defaultMessage: 'Allow actions throughout this chat?'},
    sessionHint: {id: 'agents.request.session_hint', defaultMessage: 'This can also approve other pending requests in this chat. The agent may continue without asking you again.'},
    reject: {id: 'agents.harness.request.deny', defaultMessage: 'Decline'},
    cancel: {id: 'mobile.post.cancel', defaultMessage: 'Cancel'},
    submit: {id: 'agents.harness.request.submit', defaultMessage: 'Send answer'},
    dismiss: {id: 'agents.harness.request.dismiss', defaultMessage: 'Skip'},
    custom: {id: 'agents.harness.request.custom_answer_placeholder', defaultMessage: 'Or write your own answer…'},
    answer: {id: 'agents.harness.request.input_placeholder', defaultMessage: 'Your answer…'},
    multi: {id: 'agents.request.multi', defaultMessage: 'Choose one or more options.'},
    failed: {id: 'agents.request.failed', defaultMessage: 'Couldn’t send your response. Try again.'},
    noDetails: {id: 'agents.request.no_details', defaultMessage: 'The agent did not describe this action. Decline if you are unsure.'},
});

export interface HarnessRuntimeRequestCardProps {
    request: AgentRuntimeRequest;
    disabled?: boolean;
    onRespond: (
        requestId: string,
        status: AgentRuntimeRequestDecisionStatus,
        response?: Record<string, unknown>,
    ) => Promise<string | null>;
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    card: {
        marginTop: 8,
        padding: 14,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.16),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.04),
        gap: 8,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    title: {
        flex: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    service: {
        color: theme.linkColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    action: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 200, 'SemiBold'),
    },
    field: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 100),
    },
    fieldLabel: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    pressed: {opacity: 0.72},
    reason: {
        color: changeOpacity(theme.centerChannelColor, 0.78),
        ...golosTypography('Body', 75),
    },
    code: {
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.06),
        padding: 8,
    },
    codeText: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 50),
    },
    actionsRow: {
        gap: 8,
        marginTop: 4,
    },
    primaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: theme.buttonBg,
        borderRadius: 12,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE,
    },
    primaryButtonText: {
        color: theme.buttonColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    dangerButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.dndIndicator, 0.14),
        borderRadius: 12,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE,
    },
    dangerButtonText: {
        color: theme.dndIndicator,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    secondaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        borderRadius: 12,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE,
    },
    secondaryButtonText: {
        color: changeOpacity(theme.centerChannelColor, 0.8),
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    buttonDisabled: {
        opacity: 0.5,
    },
    questionContainer: {
        gap: 6,
        marginBottom: 8,
    },
    questionHeader: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...golosTypography('Body', 50, 'SemiBold'),
    },
    questionText: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 100),
    },
    optionsWrap: {
        gap: 6,
    },
    optionChip: {
        minHeight: TOUCH_TARGET_SIZE,
        justifyContent: 'center',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        backgroundColor: theme.centerChannelBg,
    },
    optionChipSelected: {
        borderColor: theme.buttonBg,
        backgroundColor: changeOpacity(theme.buttonBg, 0.12),
    },
    optionLabel: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    optionLabelSelected: {
        color: theme.buttonBg,
    },
    optionDesc: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...golosTypography('Body', 50),
    },
    input: {
        minHeight: TOUCH_TARGET_SIZE,
        maxHeight: 160,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        borderRadius: 12,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.centerChannelColor,
        backgroundColor: theme.centerChannelBg,
        ...golosTypography('Body', 100),
    },
    errorText: {
        color: theme.errorTextColor,
        ...golosTypography('Body', 75),
    },
}));

const HarnessRuntimeRequestCard = ({request, disabled = false, onRespond}: HarnessRuntimeRequestCardProps) => {
    const intl = useIntl();
    const theme = useTheme();
    const canCopy = useManagedConfig<ManagedConfig>()?.copyAndPasteProtection !== 'true';
    const styles = getStyleSheet(theme);

    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string[]>>({});
    const [customByQuestion, setCustomByQuestion] = useState<Record<string, string>>({});
    const [freeformInput, setFreeformInput] = useState('');

    const isPending = request.status === 'pending';
    const payload = request.payload || {};
    const questions = useMemo(() => extractQuestionsFromRequest(request), [request]);

    const responding = useRef(false);
    const active = useRef<{id: string; supportsChat: boolean} | null>(null);
    const supportsChat = canApproveChat(request);
    const disabledSubmit = submitting || (questions.length > 0 ? questions.some((q) => {
        return !selectedByQuestion[q.id]?.length && !(q.allowFreeForm && customByQuestion[q.id]?.trim());
    }) : !freeformInput.trim());

    useEffect(() => {
        active.current = isPending && !disabled ? {id: request.id, supportsChat} : null;
        return () => {
            active.current = null;
        };
    }, [request.id, isPending, disabled, supportsChat]);

    const handleAction = async (
        status: AgentRuntimeRequestDecisionStatus,
        response?: Record<string, unknown>,
    ) => {
        // A native confirmation can outlive a change of permission or status.
        if (active.current?.id !== request.id || responding.current ||
            (response?.decision === 'acceptForSession' && !active.current.supportsChat)) {
            return;
        }
        responding.current = true;
        setSubmitting(true);
        setErrorText(null);
        try {
            const err = await onRespond(request.id, status, response);
            if (err) {
                setErrorText(intl.formatMessage(messages.failed));
            }
        } catch {
            setErrorText(intl.formatMessage(messages.failed));
        } finally {
            responding.current = false;
            setSubmitting(false);
        }
    };

    const confirmChatApproval = () => {
        if (supportsChat) {
            Alert.alert(
                intl.formatMessage(messages.sessionTitle),
                intl.formatMessage(messages.sessionHint),
                [
                    {text: intl.formatMessage(messages.cancel), style: 'cancel'},
                    {
                        text: intl.formatMessage(messages.session),
                        onPress: () => handleAction('approved', {decision: 'acceptForSession'}),
                    },
                ],
            );
        }
    };

    const toggleOption = (qId: string, label: string, multiSelect: boolean) => {
        setSelectedByQuestion((prev) => {
            const current = prev[qId] ?? [];
            if (multiSelect) {
                const exists = current.includes(label);
                return {
                    ...prev,
                    [qId]: exists ? current.filter((v) => v !== label) : [...current, label],
                };
            }
            return {
                ...prev,
                [qId]: current[0] === label ? [] : [label],
            };
        });
    };

    const handleUserInputSubmit = () => {
        if (disabledSubmit) {
            return;
        }
        if (questions.length > 0) {
            const answers: Record<string, {selected: string[]; custom?: string}> = {};
            for (const q of questions) {
                const selected = selectedByQuestion[q.id] ?? [];
                const custom = q.allowFreeForm && customByQuestion[q.id]?.trim();
                answers[q.id] = {
                    selected,
                    ...(custom ? {custom} : {}),
                };
            }
            handleAction('answered', {answers});
            return;
        }
        handleAction('answered', {answer: freeformInput.trim()});
    };

    const summary = getActionSummary(payload, intl);
    const isQuestion = request.kind === 'user_input';
    const isPlan = request.kind === 'plan_review';
    const actionLabel = isQuestion && !asString(payload.title) ? '' : summary.label;
    const approvalLabel = intl.formatMessage(isPlan ? messages.approvePlan : messages.approve);
    const plan = isPlan ? asString(payload.plan) || asString(payload.text) : '';
    const testID = `agents.harness.request.${request.id}`;

    return (
        <View
            style={styles.card}
            testID={testID}
        >
            <View style={styles.header}>
                <FormattedText
                    {...(isPending ? messages[request.kind] : states[request.status])}
                    style={styles.title}
                    accessibilityRole='header'
                />
            </View>
            {Boolean(summary.service) && <Text style={styles.service}>{summary.service}</Text>}
            {Boolean(actionLabel) && <Text style={styles.action}>{actionLabel}</Text>}
            {Boolean(summary.reason) && summary.reason !== actionLabel && <Text style={styles.reason}>{summary.reason}</Text>}
            {!disabled && isQuestion && request.status === 'answered' && questions.map((question) => {
                const labels = getSelectedLabels(request, question);
                return labels.length ? (
                    <View key={question.id}>
                        <Text style={styles.fieldLabel}>{question.question}</Text>
                        <Text style={styles.field}>{labels.join(', ')}</Text>
                    </View>
                ) : null;
            })}
            {Boolean(plan) && <Text style={styles.field}>{plan}</Text>}
            {summary.fields.map(({label, value}) => (
                <View key={label}>
                    <Text style={styles.fieldLabel}>{label}</Text>
                    <Text
                        style={styles.field}
                        selectable={canCopy}
                    >
                        {value}
                    </Text>
                </View>
            ))}
            {Boolean(summary.command) && (
                <View style={styles.code}>
                    <Text
                        selectable={canCopy}
                        style={styles.codeText}
                    >
                        {summary.command}
                    </Text>
                </View>
            )}
            {!isQuestion && isPending && !summary.label && !summary.reason && !plan && (
                <FormattedText
                    {...messages.noDetails}
                    style={styles.reason}
                />
            )}
            {!isQuestion && (
                <ActionDetails
                    payload={payload}
                    testID={`${testID}.details`}
                />
            )}

            {isPending && !disabled && !isQuestion && (
                <View style={styles.actionsRow}>
                    <Pressable
                        accessibilityRole='button'
                        accessibilityLabel={approvalLabel}
                        disabled={submitting}
                        onPress={() => handleAction('approved', {decision: 'accept'})}
                        style={({pressed}) => [styles.primaryButton, submitting && styles.buttonDisabled, pressed && styles.pressed]}
                        testID={`${testID}.approve`}
                    >
                        <CompassIcon
                            name='check'
                            size={18}
                            color={theme.buttonColor}
                        />
                        <Text style={styles.primaryButtonText}>{approvalLabel}</Text>
                    </Pressable>
                    {supportsChat && (
                        <Pressable
                            accessibilityRole='button'
                            accessibilityHint={intl.formatMessage(messages.sessionHint)}
                            disabled={submitting}
                            onPress={confirmChatApproval}
                            style={({pressed}) => [styles.secondaryButton, submitting && styles.buttonDisabled, pressed && styles.pressed]}
                            testID={`${testID}.allow_thread`}
                        >
                            <FormattedText
                                {...messages.session}
                                style={styles.secondaryButtonText}
                            />
                        </Pressable>
                    )}
                    <Pressable
                        accessibilityRole='button'
                        disabled={submitting}
                        onPress={() => handleAction('rejected', {decision: 'decline'})}
                        style={({pressed}) => [styles.dangerButton, submitting && styles.buttonDisabled, pressed && styles.pressed]}
                        testID={`${testID}.deny`}
                    >
                        <FormattedText
                            {...messages.reject}
                            style={styles.dangerButtonText}
                        />
                    </Pressable>
                </View>
            )}

            {isPending && !disabled && isQuestion && (
                <View>
                    {questions.length > 0 ? (
                        questions.map((q) => {
                            const selected = selectedByQuestion[q.id] ?? [];
                            return (
                                <View
                                    key={q.id}
                                    style={styles.questionContainer}
                                >
                                    {Boolean(q.header) && <Text style={styles.questionHeader}>{q.header}</Text>}
                                    <Text style={styles.questionText}>{q.question}</Text>
                                    {q.multiSelect && q.options.length > 0 && (
                                        <FormattedText
                                            {...messages.multi}
                                            style={styles.reason}
                                        />
                                    )}
                                    {q.options.length > 0 && (
                                        <View style={styles.optionsWrap}>
                                            {q.options.map((opt) => {
                                                const checked = selected.includes(opt.label);
                                                return (
                                                    <Pressable
                                                        key={opt.label}
                                                        accessibilityRole={q.multiSelect ? 'checkbox' : 'radio'}
                                                        accessibilityState={{checked}}
                                                        disabled={submitting}
                                                        onPress={() => toggleOption(q.id, opt.label, q.multiSelect)}
                                                        style={[styles.optionChip, checked && styles.optionChipSelected]}
                                                        testID={`${testID}.option.${opt.label}`}
                                                    >
                                                        <Text style={[styles.optionLabel, checked && styles.optionLabelSelected]}>{opt.label}</Text>
                                                        {Boolean(opt.description) && <Text style={styles.optionDesc}>{opt.description}</Text>}
                                                    </Pressable>
                                                );
                                            })}
                                        </View>
                                    )}
                                    {q.allowFreeForm && (
                                        <TextInput
                                            accessibilityLabel={q.question}
                                            editable={!submitting}
                                            multiline={true}
                                            style={styles.input}
                                            value={customByQuestion[q.id] ?? ''}
                                            onChangeText={(text) => setCustomByQuestion((prev) => ({...prev, [q.id]: text}))}
                                            placeholder={intl.formatMessage(q.options.length ? messages.custom : messages.answer)}
                                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.6)}
                                            testID={`${testID}.custom_input`}
                                        />
                                    )}
                                </View>
                            );
                        })
                    ) : (
                        <TextInput
                            editable={!submitting}
                            multiline={true}
                            style={styles.input}
                            value={freeformInput}
                            onChangeText={setFreeformInput}
                            placeholder={intl.formatMessage(messages.answer)}
                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.6)}
                            testID={`${testID}.input`}
                        />
                    )}

                    <View style={styles.actionsRow}>
                        <Pressable
                            accessibilityRole='button'
                            disabled={disabledSubmit}
                            onPress={handleUserInputSubmit}
                            style={({pressed}) => [styles.primaryButton, disabledSubmit && styles.buttonDisabled, pressed && styles.pressed]}
                            testID={`${testID}.submit`}
                        >
                            <FormattedText
                                {...messages.submit}
                                style={styles.primaryButtonText}
                            />
                        </Pressable>
                        <Pressable
                            accessibilityRole='button'
                            disabled={submitting}
                            onPress={() => handleAction('rejected', {decision: 'decline'})}
                            style={({pressed}) => [styles.secondaryButton, submitting && styles.buttonDisabled, pressed && styles.pressed]}
                            testID={`${testID}.cancel`}
                        >
                            <FormattedText
                                {...messages.dismiss}
                                style={styles.secondaryButtonText}
                            />
                        </Pressable>
                    </View>
                </View>
            )}
            {Boolean(errorText) && (
                <Text
                    accessibilityRole='alert'
                    style={styles.errorText}
                    testID={`${testID}.error`}
                >
                    {errorText}
                </Text>
            )}
        </View>
    );
};

export default HarnessRuntimeRequestCard;
