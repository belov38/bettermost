// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useMemo, useState} from 'react';
import {useIntl} from 'react-intl';
import {Pressable, ScrollView, Text, TextInput, View} from 'react-native';

import {TOUCH_TARGET_SIZE} from '@agents/constants';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentRuntimeRequest, AgentRuntimeRequestDecisionStatus} from '@agents/types';

type ParsedQuestionOption = {
    label: string;
    description?: string;
};

type ParsedQuestion = {
    id: string;
    header?: string;
    question: string;
    options: ParsedQuestionOption[];
    multiSelect: boolean;
};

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

function extractQuestionsFromRequest(req: AgentRuntimeRequest): ParsedQuestion[] {
    const payload = req.payload;
    if (!payload || typeof payload !== 'object') {
        return [];
    }
    const rawQuestions = Array.isArray((payload as Record<string, unknown>).questions) ?((payload as Record<string, unknown>).questions as Array<Record<string, unknown>>) :[];
    const out: ParsedQuestion[] = [];
    for (let i = 0; i < rawQuestions.length; i++) {
        const q = rawQuestions[i];
        if (!q || typeof q !== 'object') {
            continue;
        }
        const question = asString(q.question).trim();
        if (!question) {
            continue;
        }
        const id = asString(q.id).trim() || question;
        const header = asString(q.header).trim() || undefined;
        const multiSelect = Boolean(q.multiSelect || q.multi_select);
        const rawOptions = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
        const options: ParsedQuestionOption[] = [];
        for (const opt of rawOptions) {
            if (!opt || typeof opt !== 'object') {
                continue;
            }
            const label = asString(opt.label).trim();
            if (!label) {
                continue;
            }
            options.push({
                label,
                description: asString(opt.description).trim() || undefined,
            });
        }
        out.push({id, header, question, options, multiSelect});
    }
    return out;
}

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    card: {
        marginTop: 8,
        padding: 12,
        borderRadius: 8,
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
        ...typography('Body', 100, 'SemiBold'),
    },
    statusPill: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 10,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.1),
    },
    statusPillApproved: {
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.16),
    },
    statusPillRejected: {
        backgroundColor: changeOpacity(theme.dndIndicator, 0.16),
    },
    statusPillPending: {
        backgroundColor: changeOpacity(theme.awayIndicator, 0.18),
    },
    statusPillText: {
        color: theme.centerChannelColor,
        textTransform: 'capitalize',
        ...typography('Body', 50, 'SemiBold'),
    },
    reason: {
        color: changeOpacity(theme.centerChannelColor, 0.78),
        ...typography('Body', 75),
    },
    codeScroll: {
        maxHeight: 180,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.06),
        padding: 8,
    },
    codeText: {
        color: theme.centerChannelColor,
        fontFamily: 'monospace',
        ...typography('Body', 50),
    },
    actionsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
        marginTop: 4,
    },
    primaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: theme.buttonBg,
        borderRadius: 4,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE - 8,
    },
    primaryButtonText: {
        color: theme.buttonColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    dangerButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.dndIndicator, 0.14),
        borderRadius: 4,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE - 8,
    },
    dangerButtonText: {
        color: theme.dndIndicator,
        ...typography('Body', 75, 'SemiBold'),
    },
    secondaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        borderRadius: 4,
        paddingVertical: 8,
        paddingHorizontal: 14,
        minHeight: TOUCH_TARGET_SIZE - 8,
    },
    secondaryButtonText: {
        color: changeOpacity(theme.centerChannelColor, 0.8),
        ...typography('Body', 75, 'SemiBold'),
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
        ...typography('Body', 50, 'SemiBold'),
    },
    questionText: {
        color: theme.centerChannelColor,
        ...typography('Body', 100),
    },
    optionsWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    optionChip: {
        paddingHorizontal: 10,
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
        ...typography('Body', 75, 'SemiBold'),
    },
    optionLabelSelected: {
        color: theme.buttonBg,
    },
    optionDesc: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...typography('Body', 50),
    },
    input: {
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        borderRadius: 4,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.centerChannelColor,
        backgroundColor: theme.centerChannelBg,
        ...typography('Body', 100),
    },
    errorText: {
        color: theme.errorTextColor,
        ...typography('Body', 75),
    },
}));

const HarnessRuntimeRequestCard = ({request, disabled = false, onRespond}: HarnessRuntimeRequestCardProps) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);

    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string[]>>({});
    const [customByQuestion, setCustomByQuestion] = useState<Record<string, string>>({});
    const [freeformInput, setFreeformInput] = useState('');

    const isPending = request.status === 'pending';
    const payload = (request.payload ?? {}) as Record<string, unknown>;
    const questions = useMemo(() => extractQuestionsFromRequest(request), [request]);

    const handleAction = async (
        status: AgentRuntimeRequestDecisionStatus,
        response?: Record<string, unknown>,
    ) => {
        setSubmitting(true);
        setErrorText(null);
        const err = await onRespond(request.id, status, response);
        setSubmitting(false);
        if (err) {
            setErrorText(err);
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
        if (questions.length > 0) {
            const answers: Record<string, {selected: string[]; custom?: string}> = {};
            for (const q of questions) {
                const selected = selectedByQuestion[q.id] ?? [];
                const custom = (customByQuestion[q.id] ?? '').trim();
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

    let defaultTitle = intl.formatMessage({
        id: 'agents.harness.request.approval',
        defaultMessage: 'Approval required',
    });
    if (request.kind === 'user_input') {
        defaultTitle = intl.formatMessage({
            id: 'agents.harness.request.user_input',
            defaultMessage: 'Agent needs your input',
        });
    } else if (request.kind === 'plan_review') {
        defaultTitle = intl.formatMessage({
            id: 'agents.harness.request.plan_review',
            defaultMessage: 'Plan review required',
        });
    }

    const titleText =
        asString(payload.tool_name) ||
        asString(payload.toolName) ||
        asString(payload.title) ||
        defaultTitle;

    const commandText = Array.isArray(payload.command) ?payload.command.map((part) => String(part)).join(' ') :asString(payload.command);

    const reasonText = asString(payload.reason) || asString(payload.description) || asString(payload.prompt);

    const statusPillStyle = [
        styles.statusPill,
        (request.status === 'approved' || request.status === 'answered') && styles.statusPillApproved,
        (request.status === 'rejected' || request.status === 'cancelled' || request.status === 'expired') && styles.statusPillRejected,
        request.status === 'pending' && styles.statusPillPending,
    ];

    return (
        <View
            style={styles.card}
            testID={`agents.harness.request.${request.id}`}
        >
            <View style={styles.header}>
                <Text
                    style={styles.title}
                    numberOfLines={2}
                >
                    {titleText}
                </Text>
                <View style={statusPillStyle}>
                    <Text style={styles.statusPillText}>{request.status}</Text>
                </View>
            </View>

            {Boolean(reasonText) && (
                <Text style={styles.reason}>{reasonText}</Text>
            )}

            {Boolean(commandText) && (
                <ScrollView
                    style={styles.codeScroll}
                    nestedScrollEnabled={true}
                >
                    <Text style={styles.codeText}>{commandText}</Text>
                </ScrollView>
            )}

            {isPending && !disabled && request.kind !== 'user_input' && (
                <View style={styles.actionsRow}>
                    <Pressable
                        disabled={submitting}
                        onPress={() => handleAction('approved', {decision: 'accept'})}
                        style={({pressed}) => [
                            styles.primaryButton,
                            submitting && styles.buttonDisabled,
                            pressed && {opacity: 0.72},
                        ]}
                        testID={`agents.harness.request.${request.id}.approve`}
                    >
                        <CompassIcon
                            name='check'
                            size={14}
                            color={theme.buttonColor}
                        />
                        <FormattedText
                            id='agents.harness.request.approve'
                            defaultMessage='Approve'
                            style={styles.primaryButtonText}
                        />
                    </Pressable>
                    {request.kind === 'approval' && (
                        <Pressable
                            disabled={submitting}
                            onPress={() => handleAction('approved', {decision: 'acceptForSession'})}
                            style={({pressed}) => [
                                styles.secondaryButton,
                                submitting && styles.buttonDisabled,
                                pressed && {opacity: 0.72},
                            ]}
                            testID={`agents.harness.request.${request.id}.allow_thread`}
                        >
                            <FormattedText
                                id='agents.harness.request.allow_thread'
                                defaultMessage='Allow for this thread'
                                style={styles.secondaryButtonText}
                            />
                        </Pressable>
                    )}
                    <Pressable
                        disabled={submitting}
                        onPress={() => handleAction('rejected', {decision: 'decline'})}
                        style={({pressed}) => [
                            styles.dangerButton,
                            submitting && styles.buttonDisabled,
                            pressed && {opacity: 0.72},
                        ]}
                        testID={`agents.harness.request.${request.id}.deny`}
                    >
                        <CompassIcon
                            name='close'
                            size={14}
                            color={theme.dndIndicator}
                        />
                        <FormattedText
                            id='agents.harness.request.deny'
                            defaultMessage='Deny'
                            style={styles.dangerButtonText}
                        />
                    </Pressable>
                </View>
            )}

            {isPending && !disabled && request.kind === 'user_input' && (
                <View>
                    {questions.length > 0 ? (
                        questions.map((q) => {
                            const selected = selectedByQuestion[q.id] ?? [];
                            return (
                                <View
                                    key={q.id}
                                    style={styles.questionContainer}
                                >
                                    {Boolean(q.header) && (
                                        <Text style={styles.questionHeader}>{q.header}</Text>
                                    )}
                                    <Text style={styles.questionText}>{q.question}</Text>
                                    {q.options.length > 0 && (
                                        <View style={styles.optionsWrap}>
                                            {q.options.map((opt) => {
                                                const active = selected.includes(opt.label);
                                                return (
                                                    <Pressable
                                                        key={opt.label}
                                                        onPress={() => toggleOption(q.id, opt.label, q.multiSelect)}
                                                        style={[
                                                            styles.optionChip,
                                                            active && styles.optionChipSelected,
                                                        ]}
                                                        testID={`agents.harness.request.${request.id}.option.${opt.label}`}
                                                    >
                                                        <Text
                                                            style={[
                                                                styles.optionLabel,
                                                                active && styles.optionLabelSelected,
                                                            ]}
                                                        >
                                                            {opt.label}
                                                        </Text>
                                                        {Boolean(opt.description) && (
                                                            <Text style={styles.optionDesc}>{opt.description}</Text>
                                                        )}
                                                    </Pressable>
                                                );
                                            })}
                                        </View>
                                    )}
                                    <TextInput
                                        style={styles.input}
                                        value={customByQuestion[q.id] ?? ''}
                                        onChangeText={(text) => setCustomByQuestion((prev) => ({...prev, [q.id]: text}))}
                                        placeholder={intl.formatMessage({
                                            id: 'agents.harness.request.custom_answer_placeholder',
                                            defaultMessage: 'Or enter a custom response...',
                                        })}
                                        placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                        testID={`agents.harness.request.${request.id}.custom_input`}
                                    />
                                </View>
                            );
                        })
                    ) : (
                        <TextInput
                            style={styles.input}
                            value={freeformInput}
                            onChangeText={setFreeformInput}
                            placeholder={intl.formatMessage({
                                id: 'agents.harness.request.input_placeholder',
                                defaultMessage: 'Enter your response...',
                            })}
                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                            testID={`agents.harness.request.${request.id}.input`}
                        />
                    )}

                    <View style={styles.actionsRow}>
                        <Pressable
                            disabled={submitting}
                            onPress={handleUserInputSubmit}
                            style={({pressed}) => [
                                styles.primaryButton,
                                submitting && styles.buttonDisabled,
                                pressed && {opacity: 0.72},
                            ]}
                            testID={`agents.harness.request.${request.id}.submit`}
                        >
                            <FormattedText
                                id='agents.harness.request.submit'
                                defaultMessage='Submit'
                                style={styles.primaryButtonText}
                            />
                        </Pressable>
                        <Pressable
                            disabled={submitting}
                            onPress={() => handleAction('rejected', {decision: 'decline'})}
                            style={({pressed}) => [
                                styles.secondaryButton,
                                submitting && styles.buttonDisabled,
                                pressed && {opacity: 0.72},
                            ]}
                            testID={`agents.harness.request.${request.id}.cancel`}
                        >
                            <FormattedText
                                id='agents.harness.request.dismiss'
                                defaultMessage='Cancel'
                                style={styles.secondaryButtonText}
                            />
                        </Pressable>
                    </View>
                </View>
            )}

            {Boolean(errorText) && (
                <Text
                    style={styles.errorText}
                    testID={`agents.harness.request.${request.id}.error`}
                >
                    {errorText}
                </Text>
            )}
        </View>
    );
};

export default HarnessRuntimeRequestCard;
