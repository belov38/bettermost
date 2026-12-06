// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, screen} from '@testing-library/react';
import React from 'react';

import type {AgentProviderInstance} from '@mattermost/types/agent_harness';

import {renderWithContext} from 'tests/react_testing_utils';

import AgentComposer from './agent_composer';

const claudeProvider: AgentProviderInstance = {
    id: 'prov_claude',
    environment_id: 'env_1',
    driver_kind: 'claude',
    instance_key: 'default',
    display_name: 'Claude',
    enabled: true,
    status: 'ready',
    version: '2.1.337',
    auth_status: 'authenticated',
    capabilities: {
        supports_steer: true,
        supports_interrupt: true,
        supports_plan_mode: true,
        supports_approvals: true,
        supports_user_input: true,
        supports_reasoning: true,
        supports_resume: true,
        supports_attachments: false,
        runtime_modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
        interaction_modes: ['default', 'plan'],
    },
    models: [
        {id: 'opus', display_name: 'Opus 5.5'},
        {id: 'sonnet', display_name: 'Sonnet 5.5'},
    ],
    update_at: 1000,
};

const codexProvider: AgentProviderInstance = {
    ...claudeProvider,
    id: 'prov_codex',
    driver_kind: 'codex',
    display_name: 'Codex',
    models: [{id: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra'}],
};

describe('components/agent_harness/composer/AgentComposer', () => {
    test('renders provider, model, runtime mode, Plan toggle and Send without chat formatting chrome', () => {
        const onSubmit = jest.fn();
        const onInteractionModeChange = jest.fn();

        renderWithContext(
            <AgentComposer
                value='Fix the failing test'
                onChange={jest.fn()}
                providers={[claudeProvider, codexProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='opus'
                runtimeMode='auto'
                interactionMode='default'
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onInteractionModeChange={onInteractionModeChange}
                onSubmit={onSubmit}
            />,
        );

        expect(screen.getByTestId('agent-composer-provider')).toBeInTheDocument();
        expect(screen.getByTestId('agent-composer-model')).toHaveValue('opus');
        expect(screen.getByTestId('agent-composer-runtime-mode')).toHaveValue('auto');
        expect(screen.getByTestId('agent-composer-plan-toggle')).toBeInTheDocument();

        // Zero Mattermost formatting toolbar buttons
        expect(screen.queryByLabelText(/bold/i)).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/italic/i)).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/emoji/i)).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('agent-composer-plan-toggle'));
        expect(onInteractionModeChange).toHaveBeenCalledWith('plan');

        fireEvent.click(screen.getByTestId('agent-composer-send-btn'));
        expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    test('requires explicit confirmation before enabling Full access mode', () => {
        const onRuntimeModeChange = jest.fn();

        renderWithContext(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model=''
                runtimeMode='auto'
                interactionMode='default'
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={onRuntimeModeChange}
                onInteractionModeChange={jest.fn()}
                onSubmit={jest.fn()}
                workspaceLabel='/home/user/workspace'
            />,
        );

        // Single provider renders static chip instead of redundant dropdown
        expect(screen.getByTestId('agent-composer-provider-static')).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('agent-composer-runtime-mode'), {target: {value: 'full-access'}});
        expect(onRuntimeModeChange).not.toHaveBeenCalled();
        expect(screen.getByTestId('agent-composer-full-access-confirm')).toBeInTheDocument();

        fireEvent.click(screen.getByTestId('agent-composer-full-access-apply'));
        expect(onRuntimeModeChange).toHaveBeenCalledWith('full-access');
    });

    test('shows explicit Steer and Stop when running and does not send on plain Enter', () => {
        const onSubmit = jest.fn();
        const onSteer = jest.fn();
        const onStop = jest.fn();

        renderWithContext(
            <AgentComposer
                value='Focus on orchestrator.go'
                onChange={jest.fn()}
                providers={[claudeProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='sonnet'
                runtimeMode='full-access'
                interactionMode='default'
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onInteractionModeChange={jest.fn()}
                settingsLocked={true}
                isRunning={true}
                supportsSteer={true}
                onSubmit={onSubmit}
                onSteer={onSteer}
                onStop={onStop}
            />,
        );

        expect(screen.getByTestId('agent-composer-locked-summary')).toBeInTheDocument();
        expect(screen.getByTestId('agent-composer-full-access-badge')).toBeInTheDocument();

        // Plain Enter while running should NOT trigger Send or Steer
        fireEvent.keyDown(screen.getByTestId('agent-composer-input'), {key: 'Enter'});
        expect(onSubmit).not.toHaveBeenCalled();
        expect(onSteer).not.toHaveBeenCalled();

        fireEvent.click(screen.getByTestId('agent-composer-steer-btn'));
        expect(onSteer).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByTestId('agent-composer-stop-btn'));
        expect(onStop).toHaveBeenCalledTimes(1);
    });
});
