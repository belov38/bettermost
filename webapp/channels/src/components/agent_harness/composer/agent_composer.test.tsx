// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, screen} from '@testing-library/react';
import React from 'react';

import type {AgentProviderInstance, AgentRuntimeRequest} from '@mattermost/types/agent_harness';

import {renderWithContext} from 'tests/react_testing_utils';

import AgentComposer from './agent_composer';
import AgentPendingRequestDrawer from './agent_pending_request_drawer';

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
    test('renders harness SVG logo, provider, model, full-access runtime mode, and Send without Plan or formatting chrome', () => {
        const onSubmit = jest.fn();

        const {container} = renderWithContext(
            <AgentComposer
                value='Summarize the quarterly report'
                onChange={jest.fn()}
                providers={[claudeProvider, codexProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='opus'
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={onSubmit}
            />,
        );

        expect(container.querySelector('[data-provider-icon="claude"]')).toBeInTheDocument();
        expect(screen.getByTestId('agent-composer-provider')).toBeInTheDocument();
        expect(screen.getByTestId('agent-composer-model')).toHaveAttribute('data-value', 'opus');
        expect(screen.getByTestId('agent-composer-model')).toHaveTextContent('Opus 5.5');
        expect(screen.getByTestId('agent-composer-runtime-mode')).toHaveAttribute('data-value', 'full-access');
        expect(screen.getByTestId('agent-composer-runtime-mode')).toHaveTextContent('Full access');

        // Plan mode toggle and Mattermost formatting buttons are absent
        expect(screen.queryByTestId('agent-composer-plan-toggle')).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/bold/i)).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/italic/i)).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/emoji/i)).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('agent-composer-send-btn'));
        expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    test('defaults empty runtimeMode to full-access and switches runtime mode directly via custom listbox', () => {
        const onRuntimeModeChange = jest.fn();

        renderWithContext(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model=''
                runtimeMode=''
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={onRuntimeModeChange}
                onSubmit={jest.fn()}
            />,
        );

        // Single eligible provider remains clickable via menu so Manage providers… stays one click away
        expect(screen.getByTestId('agent-composer-provider')).toHaveAttribute('aria-haspopup', 'menu');
        expect(screen.getByTestId('agent-composer-runtime-mode')).toHaveAttribute('data-value', 'full-access');

        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode'));
        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode-option-approval-required'));
        expect(onRuntimeModeChange).toHaveBeenCalledWith('approval-required');

        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode'));
        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode-option-full-access'));
        expect(onRuntimeModeChange).toHaveBeenCalledWith('full-access');
    });

    test('shows Steer and circular Stop when running and does not send on plain Enter', () => {
        const onSubmit = jest.fn();
        const onSteer = jest.fn();
        const onStop = jest.fn();

        renderWithContext(
            <AgentComposer
                value='Focus on summary section'
                onChange={jest.fn()}
                providers={[claudeProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='sonnet'
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                settingsLocked={true}
                isRunning={true}
                supportsSteer={true}
                onSubmit={onSubmit}
                onSteer={onSteer}
                onStop={onStop}
            />,
        );

        expect(screen.getByTestId('agent-composer-locked-summary')).toBeInTheDocument();
        expect(screen.getByTestId('agent-composer-runtime-badge')).toHaveTextContent('Full access');
        expect(screen.getByTestId('agent-composer-steer-btn')).toBeInTheDocument();
        expect(screen.getByTestId('agent-composer-stop-btn')).toBeInTheDocument();

        const textarea = screen.getByTestId('agent-composer-input');
        fireEvent.keyDown(textarea, {key: 'Enter'});
        expect(onSubmit).not.toHaveBeenCalled();
        expect(onSteer).not.toHaveBeenCalled();

        fireEvent.keyDown(textarea, {key: 'Enter', metaKey: true});
        expect(onSteer).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByTestId('agent-composer-stop-btn'));
        expect(onStop).toHaveBeenCalledTimes(1);
    });

    test('AgentPendingRequestDrawer renders user_input options and submits structured answers cleanly', async () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const req: AgentRuntimeRequest = {
            id: 'req_drawer_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'user_input',
            status: 'pending',
            payload: {
                questions: [
                    {
                        id: 'scope',
                        header: 'Task',
                        question: 'Which deliverable should I focus on first?',
                        options: [
                            {label: 'Executive brief', description: 'One-page summary for leadership'},
                            {label: 'Detailed metrics', description: 'Breakdown by team and week'},
                        ],
                    },
                ],
            },
            create_at: 100,
            resolved_at: 0,
        };

        renderWithContext(
            <AgentPendingRequestDrawer
                request={req}
                onRespond={onRespond}
            />,
        );

        expect(screen.getByTestId('agent-pending-drawer-req_drawer_1')).toBeInTheDocument();
        expect(screen.getByTestId('agent-request-submit-req_drawer_1')).toBeDisabled();

        fireEvent.click(screen.getByRole('button', {name: /Executive brief/i}));
        expect(screen.getByTestId('agent-request-submit-req_drawer_1')).not.toBeDisabled();

        fireEvent.click(screen.getByTestId('agent-request-submit-req_drawer_1'));
        expect(onRespond).toHaveBeenCalledWith('req_drawer_1', 'answered', {
            answers: {scope: {answers: ['Executive brief']}},
        });
    });

    test('AgentPendingRequestDrawer shows Codex permissions & Claude command details and hides ExitPlanMode title', () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const codexPermReq: AgentRuntimeRequest = {
            id: 'req_perm_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                approval_type: 'permissions',
                title: 'ExitPlanMode',
                permissions: {
                    filesystem: {write: ['/home/user/workspace']},
                    network: true,
                },
            },
            create_at: 100,
            resolved_at: 0,
        };

        const {rerender} = renderWithContext(
            <AgentPendingRequestDrawer
                request={codexPermReq}
                pendingCount={2}
                onRespond={onRespond}
            />,
        );

        expect(screen.getByTestId('agent-pending-drawer-queue-count')).toHaveTextContent('1 of 2');
        expect(screen.getByTestId('agent-drawer-details-req_perm_1')).toHaveTextContent('Filesystem');
        expect(screen.getByTestId('agent-drawer-details-req_perm_1')).toHaveTextContent('/home/user/workspace');
        expect(screen.getByTestId('agent-drawer-details-req_perm_1')).toHaveTextContent('Network');
        expect(screen.queryByText('ExitPlanMode')).not.toBeInTheDocument();

        const claudeCmdReq: AgentRuntimeRequest = {
            id: 'req_cmd_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                approval_type: 'tool',
                tool_name: 'Bash',
                arguments: {command: 'git status --short'},
            },
            create_at: 101,
            resolved_at: 0,
        };

        rerender(
            <AgentPendingRequestDrawer
                request={claudeCmdReq}
                onRespond={onRespond}
            />,
        );
        expect(screen.getByTestId('agent-drawer-command-req_cmd_1')).toHaveTextContent('git status --short');
    });

    test('AgentPendingRequestDrawer handles flat question payload, respects allow_free_form=false, and enforces single-choice exclusivity', () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const flatReq: AgentRuntimeRequest = {
            id: 'req_flat_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'user_input',
            status: 'pending',
            payload: {
                question: 'Choose release track',
                allow_free_form: false,
                options: [
                    {label: 'Beta'},
                    {label: 'Stable'},
                ],
            },
            create_at: 100,
            resolved_at: 0,
        };

        renderWithContext(
            <AgentPendingRequestDrawer
                request={flatReq}
                onRespond={onRespond}
            />,
        );

        expect(screen.getByText('Choose release track')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-drawer-custom-input-req_flat_1')).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: /Stable/i}));
        fireEvent.click(screen.getByTestId('agent-request-submit-req_flat_1'));
        expect(onRespond).toHaveBeenCalledWith('req_flat_1', 'answered', {
            answers: {'Choose release track': {answers: ['Stable']}},
        });
    });

    test('AgentPendingRequestDrawer renders Codex tagged filesystem entries, move_path patches, full URLs, and expandable target lists', () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const codexPermReq: AgentRuntimeRequest = {
            id: 'req_codex_perm',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                approval_type: 'permissions',
                permissions: {
                    fileSystem: {
                        entries: [
                            {path: {type: 'path', path: '/workspace/a.ts'}, access: 'write'},
                            {path: {type: 'glob_pattern', pattern: '/workspace/src/**/*.ts'}, access: 'write'},
                            {path: {type: 'special', value: {kind: 'project_roots', subpath: 'docs'}}, access: 'write'},
                            {path: {type: 'special', value: {kind: 'tmpdir'}}, access: 'write'},
                            {path: {type: 'special', value: {kind: 'slash_tmp'}}, access: 'read'},
                        ],
                    },
                },
            },
            create_at: 100,
            resolved_at: 0,
        };

        const {rerender} = renderWithContext(
            <AgentPendingRequestDrawer
                request={codexPermReq}
                onRespond={onRespond}
            />,
        );

        const details = screen.getByTestId('agent-drawer-details-req_codex_perm');
        expect(details).not.toHaveTextContent('[object Object]');
        expect(details).toHaveTextContent('/workspace/a.ts');
        expect(details).toHaveTextContent('Glob /workspace/src/**/*.ts');
        expect(details).toHaveTextContent('Project roots/docs');
        expect(details).toHaveTextContent('Temp directory ($TMPDIR)');
        expect(details).not.toHaveTextContent('/tmp');

        const toggleBtn = screen.getByTestId('agent-drawer-details-toggle-req_codex_perm');
        expect(toggleBtn).toHaveTextContent('Show all 5 items');
        fireEvent.click(toggleBtn);
        expect(screen.getByTestId('agent-drawer-details-req_codex_perm')).toHaveTextContent('/tmp');

        const patchReq: AgentRuntimeRequest = {
            id: 'req_codex_patch',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                approval_type: 'file_change',
                file_changes: {
                    'docs/old.md': {type: 'update', unified_diff: '@@ ... @@', move_path: 'docs/new.md'},
                    'src/app.ts': {type: 'add', content: 'export {};'},
                },
            },
            create_at: 101,
            resolved_at: 0,
        };

        rerender(
            <AgentPendingRequestDrawer
                request={patchReq}
                onRespond={onRespond}
            />,
        );

        const patchDetails = screen.getByTestId('agent-drawer-details-req_codex_patch');
        expect(patchDetails).toHaveTextContent('docs/old.md');
        expect(patchDetails).toHaveTextContent('docs/new.md');
        expect(patchDetails).toHaveTextContent('Add: src/app.ts');

        const longUrl = 'https://api.example.com/v2/organizations/acme-corp/workspaces/production/reports/2026/quarterly-summary?format=json&include=audit';
        const webFetchReq: AgentRuntimeRequest = {
            id: 'req_webfetch',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                approval_type: 'tool',
                tool_name: 'WebFetch',
                arguments: {url: longUrl},
            },
            create_at: 102,
            resolved_at: 0,
        };

        rerender(
            <AgentPendingRequestDrawer
                request={webFetchReq}
                onRespond={onRespond}
            />,
        );

        expect(screen.getByTestId('agent-drawer-details-req_webfetch')).toHaveTextContent(`URL: ${longUrl}`);
    });

    test('AgentPendingRequestDrawer allows text entry for optionless Codex question even when isOther is false', () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const textOnlyReq: AgentRuntimeRequest = {
            id: 'req_codex_text',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'user_input',
            status: 'pending',
            payload: {
                questions: [
                    {
                        id: 'branch',
                        question: 'Which branch should I compare against?',
                        options: null,
                        isOther: false,
                    },
                ],
            },
            create_at: 100,
            resolved_at: 0,
        };

        renderWithContext(
            <AgentPendingRequestDrawer
                request={textOnlyReq}
                onRespond={onRespond}
            />,
        );

        const input = screen.getByTestId('agent-drawer-custom-input-req_codex_text');
        const submit = screen.getByTestId('agent-request-submit-req_codex_text');
        expect(submit).toBeDisabled();

        fireEvent.change(input, {target: {value: 'release/v2'}});
        expect(submit).toBeEnabled();
        fireEvent.click(submit);

        expect(onRespond).toHaveBeenCalledWith('req_codex_text', 'answered', {
            answers: {branch: {answers: ['release/v2']}},
        });
    });

    test('hides effort selector for OpenCode and for known models without supported_efforts', () => {
        const onChange = jest.fn();
        const onSubmit = jest.fn();
        const onReasoningEffortChange = jest.fn();

        const openCodeProv: AgentProviderInstance = {
            ...claudeProvider,
            id: 'prov_oc',
            driver_kind: 'opencode',
            display_name: 'OpenCode',
            models: [{id: 'oc-1', display_name: 'OC 1', supports_reasoning: true, is_default: true}],
        };
        const mixedClaudeProv: AgentProviderInstance = {
            ...claudeProvider,
            id: 'prov_cl',
            models: [
                {id: 'haiku-no-effort', display_name: 'Haiku', supports_reasoning: false, is_default: true},
                {id: 'opus-effort', display_name: 'Opus', supports_reasoning: true, supported_efforts: ['low', 'high']},
            ],
        };

        const noop = jest.fn();
        const {rerender} = renderWithContext(
            <AgentComposer
                value=''
                onChange={onChange}
                onSubmit={onSubmit}
                driverKind='opencode'
                providerInstanceId='prov_oc'
                providers={[openCodeProv]}
                model='oc-1'
                reasoningEffort=''
                onProviderChange={noop}
                onModelChange={noop}
                onReasoningEffortChange={onReasoningEffortChange}
                onRuntimeModeChange={noop}
                runtimeMode='full-access'
            />,
        );
        expect(screen.queryByTestId('agent-composer-effort')).not.toBeInTheDocument();

        rerender(
            <AgentComposer
                value=''
                onChange={onChange}
                onSubmit={onSubmit}
                driverKind='claude'
                providerInstanceId='prov_cl'
                providers={[mixedClaudeProv]}
                model='haiku-no-effort'
                reasoningEffort=''
                onProviderChange={noop}
                onModelChange={noop}
                onReasoningEffortChange={onReasoningEffortChange}
                onRuntimeModeChange={noop}
                runtimeMode='full-access'
            />,
        );
        expect(screen.queryByTestId('agent-composer-effort')).not.toBeInTheDocument();

        rerender(
            <AgentComposer
                value=''
                onChange={onChange}
                onSubmit={onSubmit}
                driverKind='claude'
                providerInstanceId='prov_cl'
                providers={[mixedClaudeProv]}
                model='opus-effort'
                reasoningEffort='high'
                onProviderChange={noop}
                onModelChange={noop}
                onReasoningEffortChange={onReasoningEffortChange}
                onRuntimeModeChange={noop}
                runtimeMode='full-access'
            />,
        );
        expect(screen.getByTestId('agent-composer-effort')).toHaveAttribute('data-value', 'high');
        expect(screen.getByTestId('agent-composer-effort')).toHaveTextContent('High');
    });

    test('resolves concrete models without synthetic Default model, preserves legacy IDs, and supports Auto vs concrete effort with ARIA listbox keyboard nav', () => {
        const onModelChange = jest.fn();
        const onEffortChange = jest.fn();

        const claudeWithEfforts: AgentProviderInstance = {
            ...claudeProvider,
            models: [
                {id: 'opus', display_name: 'Opus 5.5', supports_reasoning: true, supported_efforts: ['low', 'medium', 'high', 'max']},
                {id: 'sonnet', display_name: 'Sonnet 5.5', supports_reasoning: true, supported_efforts: ['low', 'medium', 'high']},
            ],
        };
        const codexWithDefault: AgentProviderInstance = {
            ...codexProvider,
            models: [
                {id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', is_default: true, supports_reasoning: true, supported_efforts: ['low', 'medium', 'high'], default_effort: 'low'},
                {id: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', supports_reasoning: true, supported_efforts: ['low', 'medium', 'high'], default_effort: 'high'},
            ],
        };
        const emptyCatalogProv: AgentProviderInstance = {
            ...claudeProvider,
            id: 'prov_empty',
            models: [],
        };

        const {rerender} = renderWithContext(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeWithEfforts, codexWithDefault]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model=''
                reasoningEffort=''
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={onModelChange}
                onReasoningEffortChange={onEffortChange}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );

        // Empty model resolves to concrete first model ("Opus 5.5"), NOT "Default model"
        const modelTrigger = screen.getByTestId('agent-composer-model');
        expect(modelTrigger).toHaveTextContent('Opus 5.5');
        expect(modelTrigger).toHaveAttribute('data-value', 'opus');
        expect(modelTrigger).toHaveAttribute('aria-haspopup', 'listbox');
        expect(modelTrigger).toHaveAttribute('aria-expanded', 'false');

        // Open via keyboard, navigate Down to Sonnet 5.5, and commit via Enter
        fireEvent.keyDown(modelTrigger, {key: 'ArrowDown'});
        expect(modelTrigger).toHaveAttribute('aria-expanded', 'true');
        const listbox = screen.getByTestId('agent-composer-model-listbox');
        expect(listbox).toBeInTheDocument();
        expect(listbox).not.toHaveTextContent('Default model');
        expect(screen.getByTestId('agent-composer-model-option-opus')).toHaveAttribute('aria-selected', 'true');

        fireEvent.keyDown(listbox, {key: 'ArrowDown'});

        // Moving keyboard focus leaves committed aria-selected on opus until commit
        expect(screen.getByTestId('agent-composer-model-option-opus')).toHaveAttribute('aria-selected', 'true');
        fireEvent.keyDown(listbox, {key: 'Enter'});
        expect(onModelChange).toHaveBeenCalledWith('sonnet');
        expect(screen.queryByTestId('agent-composer-model-listbox')).not.toBeInTheDocument();

        // Claude without default_effort shows "Auto effort" first in menu
        const effortTrigger = screen.getByTestId('agent-composer-effort');
        expect(effortTrigger).toHaveTextContent('Auto effort');
        fireEvent.click(effortTrigger);
        const effortOptions = screen.getAllByRole('option');
        expect(effortOptions[0]).toHaveTextContent('Auto effort');
        expect(effortOptions[0]).toHaveAttribute('aria-selected', 'true');
        fireEvent.keyDown(screen.getByTestId('agent-composer-effort-listbox'), {key: 'Escape'});
        expect(screen.queryByTestId('agent-composer-effort-listbox')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(effortTrigger);

        // Codex with concrete default_effort shows "Low" and omits Auto effort
        rerender(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeWithEfforts, codexWithDefault]}
                driverKind='codex'
                providerInstanceId='prov_codex'
                model=''
                reasoningEffort=''
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={onModelChange}
                onReasoningEffortChange={onEffortChange}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );
        expect(screen.getByTestId('agent-composer-model')).toHaveTextContent('GPT-6.2-Sol');
        expect(screen.getByTestId('agent-composer-effort')).toHaveTextContent('Low');
        fireEvent.click(screen.getByTestId('agent-composer-effort'));
        expect(screen.getByTestId('agent-composer-effort-listbox')).not.toHaveTextContent('Auto effort');
        expect(screen.getByTestId('agent-composer-effort-option-low')).toHaveAttribute('aria-selected', 'true');

        // Legacy explicit model missing from catalog is preserved and checked
        rerender(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeWithEfforts]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='claude-legacy-3'
                reasoningEffort=''
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={onModelChange}
                onReasoningEffortChange={onEffortChange}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );
        expect(screen.getByTestId('agent-composer-model')).toHaveTextContent('claude-legacy-3');
        fireEvent.click(screen.getByTestId('agent-composer-model'));
        expect(screen.getByTestId('agent-composer-model-option-claude-legacy-3')).toHaveAttribute('aria-selected', 'true');

        // Empty catalog with empty model renders static "Default model"
        rerender(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[emptyCatalogProv]}
                driverKind='claude'
                providerInstanceId='prov_empty'
                model=''
                reasoningEffort=''
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={onModelChange}
                onReasoningEffortChange={onEffortChange}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );
        expect(screen.getByTestId('agent-composer-model-static')).toHaveTextContent('Default model');
    });

    test('confirming the checked provider is a no-op and settingsBusy preserves trigger focus without unmounting', () => {
        const onProviderChange = jest.fn();
        const {rerender} = renderWithContext(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeProvider, codexProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='sonnet'
                reasoningEffort='high'
                runtimeMode='full-access'
                onProviderChange={onProviderChange}
                onModelChange={jest.fn()}
                onReasoningEffortChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );

        const providerTrigger = screen.getByTestId('agent-composer-provider');
        fireEvent.keyDown(providerTrigger, {key: 'Enter'});
        const menu = screen.getByTestId('agent-composer-provider-menu');
        fireEvent.keyDown(menu, {key: 'Enter'});
        expect(onProviderChange).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(providerTrigger);

        // settingsBusy keeps the focused trigger mounted with aria-disabled instead of unmounting to locked summary
        rerender(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeProvider, codexProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='sonnet'
                reasoningEffort='high'
                runtimeMode='full-access'
                settingsBusy={true}
                onProviderChange={onProviderChange}
                onModelChange={jest.fn()}
                onReasoningEffortChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );
        expect(screen.getByTestId('agent-composer-provider')).toHaveAttribute('aria-disabled', 'true');
        expect(document.activeElement).toBe(providerTrigger);
    });

    test('provider menu uses menuitemradio, excludes ineligible providers, and exposes Manage providers…', () => {
        const onProviderChange = jest.fn();
        const onManageProviders = jest.fn();
        const unauthCodex: AgentProviderInstance = {
            ...codexProvider,
            auth_status: 'unauthenticated',
        };

        renderWithContext(
            <AgentComposer
                value='Draft preserved'
                onChange={jest.fn()}
                providers={[claudeProvider, unauthCodex]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='opus'
                runtimeMode='full-access'
                sendBlocked={true}
                onProviderChange={onProviderChange}
                onManageProviders={onManageProviders}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );

        // Textarea remains editable while sendBlocked disables Send
        expect(screen.getByTestId('agent-composer-input')).not.toBeDisabled();
        expect(screen.getByTestId('agent-composer-send-btn')).toBeDisabled();

        const trigger = screen.getByTestId('agent-composer-provider');
        fireEvent.click(trigger);

        const menu = screen.getByRole('menu');
        expect(menu).toBeInTheDocument();
        expect(screen.getByRole('menuitemradio', {name: /Claude/i})).toHaveAttribute('aria-checked', 'true');
        expect(screen.queryByRole('menuitemradio', {name: /Codex/i})).not.toBeInTheDocument();

        const manageItem = screen.getByRole('menuitem', {name: /Manage providers/i});
        fireEvent.click(manageItem);
        expect(onManageProviders).toHaveBeenCalledTimes(1);
        expect(onProviderChange).not.toHaveBeenCalled();
    });

    test('missing saved provider leaves single replacement unchecked so user can switch, and ArrowUp focuses last menu item', () => {
        const onProviderChange = jest.fn();
        renderWithContext(
            <AgentComposer
                value='Draft preserved'
                onChange={jest.fn()}
                providers={[codexProvider]}
                driverKind='claude'
                providerInstanceId='prov_deleted'
                model=''
                runtimeMode='full-access'
                onProviderChange={onProviderChange}
                onManageProviders={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );

        const trigger = screen.getByTestId('agent-composer-provider');

        // ArrowUp opens menu with focus on the last item (Manage providers…)
        fireEvent.keyDown(trigger, {key: 'ArrowUp'});
        const manageItem = screen.getByRole('menuitem', {name: /Manage providers/i});
        expect(document.activeElement).toBe(manageItem);

        // Single replacement provider (Codex) is NOT checked and selecting it invokes onProviderChange
        const codexItem = screen.getByRole('menuitemradio', {name: /Codex/i});
        expect(codexItem).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(codexItem);
        expect(onProviderChange).toHaveBeenCalledWith({
            driverKind: 'codex',
            providerInstanceId: 'prov_codex',
        });
    });

    test('legacy thread with empty providerInstanceId and unavailable driver leaves single replacement unchecked', () => {
        const onProviderChange = jest.fn();
        renderWithContext(
            <AgentComposer
                value='Legacy thread draft'
                onChange={jest.fn()}
                providers={[codexProvider]}
                driverKind='claude'
                providerInstanceId=''
                model=''
                runtimeMode='full-access'
                onProviderChange={onProviderChange}
                onManageProviders={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );

        fireEvent.click(screen.getByTestId('agent-composer-provider'));
        const codexItem = screen.getByRole('menuitemradio', {name: /Codex/i});
        expect(codexItem).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(codexItem);
        expect(onProviderChange).toHaveBeenCalledWith({
            driverKind: 'codex',
            providerInstanceId: 'prov_codex',
        });
    });

    test('ambiguous legacy thread passing currentProvider=null leaves sole eligible same-driver instance unchecked and selectable', () => {
        const onProviderChange = jest.fn();
        renderWithContext(
            <AgentComposer
                value='Ambiguous legacy draft'
                onChange={jest.fn()}
                providers={[claudeProvider]}
                currentProvider={null}
                driverKind='claude'
                providerInstanceId=''
                model=''
                runtimeMode='full-access'
                onProviderChange={onProviderChange}
                onManageProviders={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
            />,
        );

        fireEvent.click(screen.getByTestId('agent-composer-provider'));
        const claudeItem = screen.getByRole('menuitemradio', {name: /Claude/i});
        expect(claudeItem).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(claudeItem);
        expect(onProviderChange).toHaveBeenCalledWith({
            driverKind: 'claude',
            providerInstanceId: 'prov_claude',
        });
    });
});
