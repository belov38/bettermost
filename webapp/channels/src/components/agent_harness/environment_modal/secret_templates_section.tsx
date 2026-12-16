// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import type {AgentSecretTemplate} from '@mattermost/types/agent_harness';

import './secret_templates_section.scss';

type Props = {
    templates: AgentSecretTemplate[];
    secretKeys: string[];
    disabled: boolean;

    // Resolves to true when the values were saved; the section then clears its inputs.
    onSave: (set: Record<string, string>) => Promise<boolean>;
    onRemove: (key: string) => void;
};

type TemplateGroup = {
    name: string;
    templates: AgentSecretTemplate[];
};

// groupTemplates keeps the admin's order: groups appear in the order of their first template.
export function groupTemplates(templates: AgentSecretTemplate[]): TemplateGroup[] {
    const groups: TemplateGroup[] = [];
    const byName = new Map<string, TemplateGroup>();
    for (const t of templates) {
        const name = t.group?.trim() ?? '';
        let group = byName.get(name);
        if (!group) {
            group = {name, templates: []};
            byName.set(name, group);
            groups.push(group);
        }
        group.templates.push(t);
    }
    return groups;
}

const SecretTemplatesSection: React.FC<Props> = ({templates, secretKeys, disabled, onSave, onRemove}) => {
    const {formatMessage} = useIntl();
    const [values, setValues] = useState<Record<string, string>>({});

    const filled = useMemo(() => new Set(secretKeys), [secretKeys]);
    const groups = useMemo(() => groupTemplates(templates), [templates]);
    const missingRequired = templates.filter((t) => t.required && !filled.has(t.key)).length;
    const changedKeys = Object.keys(values).filter((k) => values[k] !== '');

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const set: Record<string, string> = {};
        for (const t of templates) {
            const value = values[t.key];
            if (value) {
                set[t.key] = value;
            }
        }
        if (Object.keys(set).length === 0) {
            return;
        }
        if (await onSave(set)) {
            setValues({});
        }
    };

    const renderField = (t: AgentSecretTemplate) => {
        const isFilled = filled.has(t.key);
        const inputId = `agent-secret-template-${t.key}`;
        const descriptionId = t.description ? `${inputId}-description` : undefined;
        return (
            <div
                key={t.key}
                className='SecretTemplates__field'
                data-testid={`agent-secret-template-${t.key}`}
            >
                <div className='SecretTemplates__fieldHeader'>
                    <label
                        htmlFor={inputId}
                        className='SecretTemplates__label'
                    >
                        {t.label}
                        {t.required && (
                            <span className='SecretTemplates__required'>
                                <FormattedMessage
                                    id='agent_harness.secret_templates.required'
                                    defaultMessage='Required'
                                />
                            </span>
                        )}
                    </label>
                    <span
                        className={isFilled ? 'SecretTemplates__status SecretTemplates__status--filled' : 'SecretTemplates__status SecretTemplates__status--missing'}
                        data-testid={`agent-secret-template-status-${t.key}`}
                    >
                        {isFilled ? (
                            <FormattedMessage
                                id='agent_harness.secret_templates.filled'
                                defaultMessage='Saved'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.secret_templates.missing'
                                defaultMessage='Not set'
                            />
                        )}
                    </span>
                </div>
                {t.description && (
                    <p
                        id={descriptionId}
                        className='SecretTemplates__description'
                    >
                        {t.description}
                    </p>
                )}
                <div className='SecretTemplates__inputRow'>
                    <input
                        id={inputId}
                        type={t.sensitive ? 'password' : 'text'}
                        className='form-control'
                        value={values[t.key] ?? ''}
                        onChange={(e) => {
                            const value = e.target.value;
                            setValues((prev) => ({...prev, [t.key]: value}));
                        }}
                        placeholder={isFilled ? formatMessage({id: 'agent_harness.secret_templates.replace_placeholder', defaultMessage: 'Enter a new value to replace it'}) : t.placeholder}
                        autoComplete={t.sensitive ? 'new-password' : 'off'}
                        spellCheck={false}
                        disabled={disabled}
                        aria-describedby={descriptionId}
                        data-testid={`agent-secret-template-input-${t.key}`}
                    />
                    {isFilled && (
                        <button
                            type='button'
                            className='btn btn-tertiary btn-sm'
                            disabled={disabled}
                            onClick={() => onRemove(t.key)}
                            aria-label={formatMessage({id: 'agent_harness.secret_templates.remove_label', defaultMessage: 'Remove {label}'}, {label: t.label})}
                            data-testid={`agent-secret-template-remove-${t.key}`}
                        >
                            <FormattedMessage
                                id='agent_harness.secrets.delete'
                                defaultMessage='Remove'
                            />
                        </button>
                    )}
                </div>
            </div>
        );
    };

    return (
        <form
            className='SecretTemplates'
            onSubmit={handleSubmit}
            data-testid='agent-secret-templates'
        >
            <p className='AgentEnvironmentModal__hint'>
                {missingRequired > 0 ? (
                    <FormattedMessage
                        id='agent_harness.secret_templates.missing_hint'
                        defaultMessage='Your administrator asks you to fill in these credentials for your agent tools. {count, plural, one {# required value is} other {# required values are}} missing. Values are write-only and saving restarts your workspace.'
                        values={{count: missingRequired}}
                    />
                ) : (
                    <FormattedMessage
                        id='agent_harness.secret_templates.hint'
                        defaultMessage='Credentials your administrator set up for your agent tools. Values are write-only and saving restarts your workspace.'
                    />
                )}
            </p>
            {groups.map((group) => (
                <fieldset
                    key={group.name || '__ungrouped'}
                    className='SecretTemplates__group'
                >
                    {group.name && <legend className='SecretTemplates__groupName'>{group.name}</legend>}
                    {group.templates.map(renderField)}
                </fieldset>
            ))}
            <div className='SecretTemplates__actions'>
                <button
                    type='submit'
                    className='btn btn-primary btn-sm'
                    disabled={disabled || changedKeys.length === 0}
                    data-testid='agent-secret-templates-save'
                >
                    <FormattedMessage
                        id='agent_harness.secret_templates.save'
                        defaultMessage='Save credentials'
                    />
                </button>
            </div>
        </form>
    );
};

export default SecretTemplatesSection;
