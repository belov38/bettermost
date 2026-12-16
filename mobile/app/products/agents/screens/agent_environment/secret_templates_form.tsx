// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useMemo, useState} from 'react';
import {useIntl} from 'react-intl';
import {Pressable, Text, TextInput, View} from 'react-native';

import {TOUCH_TARGET_SIZE} from '@agents/constants';
import {groupSecretTemplates, matchesSecretTemplatePattern} from '@agents/secret_templates';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentSecretTemplate} from '@agents/types';

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        gap: 12,
    },
    heading: {
        color: theme.centerChannelColor,
        ...typography('Heading', 200),
    },
    hint: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...typography('Body', 75),
    },
    group: {
        padding: 14,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.14),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
        gap: 14,
    },
    groupName: {
        color: theme.centerChannelColor,
        ...typography('Body', 100, 'SemiBold'),
    },
    field: {
        gap: 6,
    },
    fieldHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    labelRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
        flexShrink: 1,
    },
    label: {
        color: theme.centerChannelColor,
        ...typography('Body', 100, 'SemiBold'),
    },
    required: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...typography('Body', 50),
    },
    status: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 10,
        overflow: 'hidden',
        color: theme.centerChannelColor,
        ...typography('Body', 50, 'SemiBold'),
    },
    statusFilled: {
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.16),
    },
    statusMissing: {
        backgroundColor: changeOpacity(theme.awayIndicator, 0.2),
    },
    description: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...typography('Body', 75),
    },
    inputRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    input: {
        flex: 1,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        borderRadius: 6,
        paddingHorizontal: 12,
        paddingVertical: 10,
        color: theme.centerChannelColor,
        backgroundColor: theme.centerChannelBg,
        ...typography('Body', 100),
    },
    inputError: {
        borderColor: theme.errorTextColor,
    },
    error: {
        color: theme.errorTextColor,
        ...typography('Body', 75),
    },
    removeButton: {
        justifyContent: 'center',
        paddingHorizontal: 12,
        minHeight: TOUCH_TARGET_SIZE - 4,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    removeText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    saveButton: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 14,
        paddingVertical: 10,
        minHeight: TOUCH_TARGET_SIZE - 4,
        borderRadius: 6,
        backgroundColor: theme.buttonBg,
    },
    saveText: {
        color: theme.buttonColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    disabled: {
        opacity: 0.45,
    },
    pressed: {
        opacity: 0.72,
    },
}));

type Props = {
    templates: AgentSecretTemplate[];
    secretKeys: string[];
    disabled: boolean;

    // Resolves to true when the values were saved; the form then clears its inputs.
    onSave: (set: Record<string, string>) => Promise<boolean>;
    onRemove: (key: string) => void;
};

type FieldProps = {
    template: AgentSecretTemplate;
    filled: boolean;
    value: string;
    error?: string;
    disabled: boolean;
    onChange: (key: string, value: string) => void;
    onRemove: (key: string) => void;
};

const SecretTemplateField = ({template, filled, value, error, disabled, onChange, onRemove}: FieldProps) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const testID = `agent_environment.secret_templates.${template.key}`;

    const handleChange = useCallback((text: string) => onChange(template.key, text), [onChange, template.key]);
    const handleRemove = useCallback(() => onRemove(template.key), [onRemove, template.key]);

    return (
        <View
            style={styles.field}
            testID={testID}
        >
            <View style={styles.fieldHeader}>
                <View style={styles.labelRow}>
                    <Text style={styles.label}>{template.label}</Text>
                    {template.required && (
                        <FormattedText
                            id='agents.harness.secret_templates.required'
                            defaultMessage='Required'
                            style={styles.required}
                        />
                    )}
                </View>
                {filled ? (
                    <FormattedText
                        id='agents.harness.secret_templates.filled'
                        defaultMessage='Saved'
                        style={[styles.status, styles.statusFilled]}
                        testID={`${testID}.status`}
                    />
                ) : (
                    <FormattedText
                        id='agents.harness.secret_templates.missing'
                        defaultMessage='Not set'
                        style={[styles.status, styles.statusMissing]}
                        testID={`${testID}.status`}
                    />
                )}
            </View>
            {Boolean(template.description) && (
                <Text style={styles.description}>{template.description}</Text>
            )}
            <View style={styles.inputRow}>
                <TextInput
                    style={[styles.input, Boolean(error) && styles.inputError]}
                    value={value}
                    onChangeText={handleChange}
                    secureTextEntry={template.sensitive}
                    autoCapitalize='none'
                    autoCorrect={false}
                    editable={!disabled}
                    accessibilityLabel={template.label}
                    accessibilityHint={template.description}
                    placeholder={filled ? intl.formatMessage({
                        id: 'agents.harness.secret_templates.replace_placeholder',
                        defaultMessage: 'Enter a new value to replace it',
                    }) : template.placeholder}
                    placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                    testID={`${testID}.input`}
                />
                {filled && (
                    <Pressable
                        disabled={disabled}
                        onPress={handleRemove}
                        accessibilityRole='button'
                        accessibilityLabel={intl.formatMessage({
                            id: 'agents.harness.secret_templates.remove_label',
                            defaultMessage: 'Remove {label}',
                        }, {label: template.label})}
                        style={({pressed}) => [styles.removeButton, disabled && styles.disabled, pressed && styles.pressed]}
                        testID={`${testID}.remove`}
                    >
                        <FormattedText
                            id='agents.harness.secrets.delete'
                            defaultMessage='Remove'
                            style={styles.removeText}
                        />
                    </Pressable>
                )}
            </View>
            {Boolean(error) && (
                <Text
                    style={styles.error}
                    accessibilityLiveRegion='polite'
                >
                    {error}
                </Text>
            )}
        </View>
    );
};

const SecretTemplatesForm = ({templates, secretKeys, disabled, onSave, onRemove}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const [values, setValues] = useState<Record<string, string>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});

    const filled = useMemo(() => new Set(secretKeys), [secretKeys]);
    const groups = useMemo(() => groupSecretTemplates(templates), [templates]);
    const missingRequired = templates.filter((t) => t.required && !filled.has(t.key)).length;
    const hasChanges = Object.values(values).some((v) => v !== '');

    const handleChange = useCallback((key: string, value: string) => {
        setValues((prev) => ({...prev, [key]: value}));
        setErrors((prev) => {
            if (!(key in prev)) {
                return prev;
            }
            const next = {...prev};
            delete next[key];
            return next;
        });
    }, []);

    const handleSave = usePreventDoubleTap(useCallback(async () => {
        const nextErrors: Record<string, string> = {};
        const set: Record<string, string> = {};
        for (const t of templates) {
            const value = values[t.key];
            if (!value) {
                continue;
            }
            if (!matchesSecretTemplatePattern(t.pattern, value)) {
                nextErrors[t.key] = intl.formatMessage({
                    id: 'agents.harness.secret_templates.pattern_error',
                    defaultMessage: 'This value is not in the expected format.',
                });
                continue;
            }
            set[t.key] = value;
        }
        setErrors(nextErrors);
        if (Object.keys(nextErrors).length > 0 || Object.keys(set).length === 0) {
            return;
        }
        if (await onSave(set)) {
            setValues({});
        }
    }, [templates, values, intl, onSave]));

    const saveDisabled = disabled || !hasChanges;

    return (
        <View
            style={styles.container}
            testID='agent_environment.secret_templates'
        >
            <FormattedText
                id='agents.harness.secret_templates.heading'
                defaultMessage='Integrations'
                style={styles.heading}
                accessibilityRole='header'
            />
            {missingRequired > 0 ? (
                <FormattedText
                    id='agents.harness.secret_templates.missing_hint'
                    defaultMessage='Your administrator asks you to fill in these credentials for your agent tools. {count, plural, one {# required value is} other {# required values are}} missing. Values are write-only and saving restarts your workspace.'
                    values={{count: missingRequired}}
                    style={styles.hint}
                    testID='agent_environment.secret_templates.hint'
                />
            ) : (
                <FormattedText
                    id='agents.harness.secret_templates.hint'
                    defaultMessage='Credentials your administrator set up for your agent tools. Values are write-only and saving restarts your workspace.'
                    style={styles.hint}
                    testID='agent_environment.secret_templates.hint'
                />
            )}
            {groups.map((group) => (
                <View
                    key={group.name || '__ungrouped'}
                    style={styles.group}
                >
                    {Boolean(group.name) && <Text style={styles.groupName}>{group.name}</Text>}
                    {group.templates.map((t) => (
                        <SecretTemplateField
                            key={t.key}
                            template={t}
                            filled={filled.has(t.key)}
                            value={values[t.key] ?? ''}
                            error={errors[t.key]}
                            disabled={disabled}
                            onChange={handleChange}
                            onRemove={onRemove}
                        />
                    ))}
                </View>
            ))}
            <Pressable
                disabled={saveDisabled}
                onPress={handleSave}
                accessibilityRole='button'
                style={({pressed}) => [styles.saveButton, saveDisabled && styles.disabled, pressed && styles.pressed]}
                testID='agent_environment.secret_templates.save'
            >
                <FormattedText
                    id='agents.harness.secret_templates.save'
                    defaultMessage='Save credentials'
                    style={styles.saveText}
                />
            </Pressable>
        </View>
    );
};

export default SecretTemplatesForm;
