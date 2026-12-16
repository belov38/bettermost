// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act} from '@testing-library/react-native';
import React from 'react';

import {fireEvent, renderWithIntlAndTheme} from '@test/intl-test-helper';

import SecretTemplatesForm from './secret_templates_form';

import type {AgentSecretTemplate} from '@agents/types';

const TEMPLATES: AgentSecretTemplate[] = [
    {group: 'Server A', key: 'TOOL_USER', label: 'Login', required: true, sensitive: false},
    {group: 'Server A', key: 'TOOL_PASSWORD', label: 'Password', required: true, sensitive: true},
    {group: 'Server A', key: 'TOOL_PIN', label: 'PIN', required: false, sensitive: true},
];

describe('SecretTemplatesForm', () => {
    it('should show Russian labels and pluralize the number of missing credentials', () => {
        const {getByLabelText, getByTestId, getByText} = renderWithIntlAndTheme(
            <SecretTemplatesForm
                templates={TEMPLATES}
                secretKeys={['TOOL_PIN']}
                disabled={false}
                onSave={jest.fn()}
                onRemove={jest.fn()}
            />,
            {locale: 'ru'},
        );

        expect(getByText('Интеграции')).toBeTruthy();
        expect(getByTestId('agent_environment.secret_templates.hint')).toHaveTextContent(/Не заполнены 2 обязательных поля/);
        expect(getByTestId('agent_environment.secret_templates.TOOL_PIN.input').props.placeholder).toBe('Новое значение');
        expect(getByLabelText('Удалить «PIN»')).toBeTruthy();
    });

    it('should show saved and missing credentials and mask sensitive inputs', () => {
        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <SecretTemplatesForm
                templates={TEMPLATES}
                secretKeys={['TOOL_USER']}
                disabled={false}
                onSave={jest.fn()}
                onRemove={jest.fn()}
            />,
        );

        expect(getByText('Server A')).toBeTruthy();
        expect(getByTestId('agent_environment.secret_templates.TOOL_USER.status')).toHaveTextContent('Saved');
        expect(getByTestId('agent_environment.secret_templates.TOOL_PASSWORD.status')).toHaveTextContent('Not set');
        expect(getByTestId('agent_environment.secret_templates.hint')).toHaveTextContent(/1 required value is missing/);
        expect(getByTestId('agent_environment.secret_templates.TOOL_PASSWORD.input').props.secureTextEntry).toBe(true);
        expect(getByTestId('agent_environment.secret_templates.TOOL_USER.input').props.secureTextEntry).toBe(false);
    });

    it('should save every entered value in one call and clear the inputs', async () => {
        const onSave = jest.fn().mockResolvedValue(true);
        const {getByTestId} = renderWithIntlAndTheme(
            <SecretTemplatesForm
                templates={TEMPLATES}
                secretKeys={[]}
                disabled={false}
                onSave={onSave}
                onRemove={jest.fn()}
            />,
        );

        fireEvent.changeText(getByTestId('agent_environment.secret_templates.TOOL_PIN.input'), '1234');
        fireEvent.changeText(getByTestId('agent_environment.secret_templates.TOOL_PASSWORD.input'), 'hunter2');
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.secret_templates.save'));
        });

        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onSave).toHaveBeenCalledWith({TOOL_PIN: '1234', TOOL_PASSWORD: 'hunter2'});
        expect(getByTestId('agent_environment.secret_templates.TOOL_PASSWORD.input').props.value).toBe('');
    });
});
