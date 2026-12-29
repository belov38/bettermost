// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, screen, waitFor} from '@testing-library/react';
import React from 'react';

import type {AgentProviderInstance, AgentRuntimeRequest} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {renderWithContext} from 'tests/react_testing_utils';

import AgentComposer, {AGENT_CITE_EVENT} from './agent_composer';
import AgentPendingRequestDrawer from './agent_pending_request_drawer';
import {
    buildComposerDraftKey,
    clearComposerDraft,
    clearComposerDraftMemoryCache,
    loadComposerDraft,
    saveComposerDraft,
} from './composer_drafts';
import * as imageCompression from './image_compression';
import {PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES} from './text_paste';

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
        expect(screen.queryByTestId('agent-composer-model')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('agent-composer-settings-trigger'));
        expect(screen.getByTestId('agent-composer-model')).toHaveAttribute('data-value', 'opus');
        expect(screen.getByTestId('agent-composer-model')).toHaveTextContent('Opus 5.5');
        expect(screen.getByTestId('agent-composer-runtime-mode')).toHaveAttribute('data-value', 'full-access');
        expect(screen.getByTestId('agent-composer-runtime-mode')).toHaveTextContent('Autonomous');

        fireEvent.click(screen.getByRole('button', {name: 'Done'}));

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

        expect(screen.getByTestId('agent-composer-provider-static')).toHaveTextContent('Claude');
        expect(screen.queryByTestId('agent-composer-provider')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-composer-runtime-mode')).toHaveAttribute('data-value', 'full-access');

        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode'));
        const runtimeListbox = screen.getByTestId('agent-composer-runtime-mode-listbox');
        expect(runtimeListbox).toHaveTextContent('Autonomous');
        expect(runtimeListbox).toHaveTextContent('without your confirmation');
        expect(runtimeListbox).toHaveTextContent('depends on the service');
        expect(runtimeListbox).toHaveTextContent('Ask first');
        expect(runtimeListbox).not.toHaveTextContent('Auto-accept edits');
        expect(runtimeListbox).not.toHaveTextContent('Supervised');
        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode-option-approval-required'));
        expect(onRuntimeModeChange).toHaveBeenCalledWith('approval-required');

        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode'));
        fireEvent.click(screen.getByTestId('agent-composer-runtime-mode-option-full-access'));
        expect(onRuntimeModeChange).toHaveBeenCalledWith('full-access');
    });

    test('prevents incomplete file submissions and keeps the draft while an approval is pending', () => {
        const props = {
            value: 'Check these invoices',
            onChange: jest.fn(),
            providers: [claudeProvider],
            driverKind: claudeProvider.driver_kind,
            model: 'sonnet',
            runtimeMode: 'approval-required' as const,
            onProviderChange: jest.fn(),
            onModelChange: jest.fn(),
            onRuntimeModeChange: jest.fn(),
            onSubmit: jest.fn(),
            onStop: jest.fn(),
            supportsSteer: true,
            onSteer: jest.fn(),
        };
        const attachments = [{id: 'f1', name: 'April.xlsx', fileId: 'f1'}, {id: 'f2', name: 'May.xlsx', error: 'Upload failed'}];
        const {rerender} = renderWithContext(
            <AgentComposer
                {...props}
                attachments={attachments}
            />,
        );

        expect(screen.getByTestId('agent-composer-send-btn')).toBeDisabled();
        expect(screen.getByRole('alert')).toHaveTextContent('Remove');
        fireEvent.keyDown(screen.getByTestId('agent-composer-input'), {key: 'Enter'});
        expect(props.onSubmit).not.toHaveBeenCalled();

        rerender(
            <AgentComposer
                {...props}
                isRunning={true}
                attachments={attachments.slice(0, 1)}
            />,
        );
        fireEvent.keyDown(screen.getByTestId('agent-composer-input'), {key: 'Enter', metaKey: true});
        expect(props.onSteer).not.toHaveBeenCalled();
        expect(screen.getByTestId('agent-composer-steer-btn')).toBeDisabled();
        expect(screen.getByRole('status')).toHaveTextContent('next message');

        rerender(
            <AgentComposer
                {...props}
                isRunning={true}
                pendingRequestDrawer={<div>{'Approval'}</div>}
            />,
        );
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-composer-steer-btn')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('agent-composer-stop-btn'));
        expect(props.onStop).toHaveBeenCalledTimes(1);
        rerender(<AgentComposer {...props}/>);
        expect(screen.getByRole('textbox')).toHaveValue(props.value);
        expect(screen.getByTestId('agent-composer-send-btn')).toBeEnabled();
    });

    test('shows Steer and circular Stop when running and never starts an ordinary send', () => {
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
        expect(screen.getByTestId('agent-composer-runtime-badge')).toHaveTextContent('Autonomous');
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

    test('while the agent works, Enter queues the message, Cmd/Ctrl+Enter guides the current task, and files can be queued', () => {
        const handlers = {onSubmit: jest.fn(), onSteer: jest.fn(), onQueue: jest.fn()};
        const composer = (overrides: Partial<React.ComponentProps<typeof AgentComposer>> = {}) => (
            <AgentComposer
                value='Then write the summary'
                onChange={jest.fn()}
                providers={[claudeProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='sonnet'
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                isRunning={true}
                supportsSteer={true}
                allowEmptyWithAttachments={true}
                {...handlers}
                {...overrides}
            />
        );
        const {rerender} = renderWithContext(composer());
        const press = (init = {}) => fireEvent.keyDown(screen.getByTestId('agent-composer-input'), {key: 'Enter', ...init});
        const expectCalls = (queued: number, steered: number) => {
            expect(handlers.onQueue).toHaveBeenCalledTimes(queued);
            expect(handlers.onSteer).toHaveBeenCalledTimes(steered);
        };

        press();
        expectCalls(1, 0);
        press({metaKey: true});
        expectCalls(1, 1);
        press({shiftKey: true});
        expectCalls(1, 1);
        fireEvent.click(screen.getByTestId('agent-composer-queue-btn'));
        expectCalls(2, 1);

        // Files cannot join the current task, so both shortcuts queue them.
        const attachments = [{id: 'a', name: 'a.pdf', fileId: 'f1'}] as any;
        rerender(composer({attachments, value: ''}));
        press({metaKey: true});
        expectCalls(3, 1);

        rerender(composer({attachments: [{id: 'a', name: 'a.pdf', uploading: true}] as any}));
        press();
        expect(screen.getByTestId('agent-composer-queue-btn')).toBeDisabled();
        expectCalls(3, 1);

        // A message on its way to the queue must not also join the current task.
        rerender(composer({isSubmitting: true}));
        press({metaKey: true});
        expect(screen.getByTestId('agent-composer-steer-btn')).toBeDisabled();
        expectCalls(3, 1);

        // With "send on Ctrl+Enter", plain Enter stays a new line.
        rerender(composer({sendOnCtrlEnter: true, supportsSteer: false}));
        press();
        expectCalls(3, 1);
        press({ctrlKey: true});
        expectCalls(4, 1);

        // A question from the agent is answered first.
        rerender(composer({pendingRequestDrawer: <div/>}));
        expect(screen.queryByTestId('agent-composer-queue-btn')).not.toBeInTheDocument();
        expectCalls(4, 1);
        expect(handlers.onSubmit).not.toHaveBeenCalled();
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

    test('files can be added to an own answer, and the answer waits for the upload', async () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const req = {
            id: 'req_files',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'user_input',
            status: 'pending',
            payload: {questions: [
                {id: 'look', question: 'What should it look like?', options: [{label: 'As now'}]},
                {id: 'size', question: 'Which size?', options: [{label: 'Large'}], allow_free_form: false},
            ]},
            create_at: 100,
            resolved_at: 0,
        } as AgentRuntimeRequest;
        let finishUpload: (result: unknown) => void = () => {};
        const upload = jest.spyOn(Client4, 'uploadFile').mockReturnValue(new Promise((resolve) => {
            finishUpload = resolve;
        }) as any);
        renderWithContext(
            <AgentPendingRequestDrawer
                request={req}
                onRespond={onRespond}
                uploadChannelId='ch_1'
            />,
        );
        const submit = screen.getByTestId('agent-request-submit-req_files');

        fireEvent.click(screen.getByRole('button', {name: /As now/}));
        fireEvent.change(screen.getByTestId('agent-drawer-file-input-req_files'), {
            target: {files: [new File(['x'], 'sketch.pdf', {type: 'application/pdf'})]},
        });
        expect(await screen.findByText('sketch.pdf')).toBeInTheDocument();

        // A file is an own answer, so it replaces the ready-made one.
        expect(screen.getByRole('button', {name: /As now/})).toHaveAttribute('aria-pressed', 'false');
        await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
        expect(submit).toBeDisabled();
        finishUpload({file_infos: [{id: 'file_1'}]});
        await waitFor(() => expect(submit).toBeEnabled());
        fireEvent.click(submit);

        // Only questions that accept an own answer accept files.
        expect(screen.queryByTestId('agent-drawer-attach-req_files')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: /Large/}));
        fireEvent.click(submit);
        expect(onRespond).toHaveBeenCalledWith('req_files', 'answered', {answers: {
            look: {selected: [], custom: '', file_ids: ['file_1']},
            size: {answers: ['Large']},
        }});
    });

    test('an answer waits for every file being prepared, and drops the files a ready-made option replaced', async () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const req = {
            id: 'req_prepare',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'user_input',
            status: 'pending',
            payload: {questions: [
                {id: 'look', question: 'What should it look like?', options: [{label: 'As now'}]},
            ]},
            create_at: 100,
            resolved_at: 0,
        } as AgentRuntimeRequest;
        const finish: Record<string, () => void> = {};
        const prepare = jest.spyOn(imageCompression, 'prepareFilesForAttachment').mockImplementation((files) => new Promise((resolve) => {
            finish[files[0].name] = () => resolve({files: [...files], warnings: [], compressedCount: 0});
        }));
        const upload = jest.spyOn(Client4, 'uploadFile').mockResolvedValue({file_infos: [{id: 'file_1'}]} as any);
        const drawer = (
            <AgentPendingRequestDrawer
                request={req}
                onRespond={onRespond}
                uploadChannelId='ch_1'
            />
        );
        const {unmount} = renderWithContext(drawer);
        let submit = screen.getByTestId('agent-request-submit-req_prepare');
        const pick = (name: string) => fireEvent.change(screen.getByTestId('agent-drawer-file-input-req_prepare'), {
            target: {files: [new File(['x'], name, {type: 'image/png'})]},
        });

        pick('a.png');
        pick('b.png');
        await act(async () => finish['a.png']());
        await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
        expect(submit).toBeDisabled();
        await act(async () => finish['b.png']());
        await waitFor(() => expect(submit).toBeEnabled());

        // The same holds when the user leaves the chat and returns before the file is ready.
        pick('c.png');
        unmount();
        renderWithContext(drawer);
        submit = screen.getByTestId('agent-request-submit-req_prepare');
        expect(submit).toBeDisabled();
        fireEvent.click(screen.getByRole('button', {name: /As now/}));
        await act(async () => finish['c.png']());
        expect(upload).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(submit).toBeEnabled());
        fireEvent.click(submit);
        expect(onRespond).toHaveBeenCalledWith('req_prepare', 'answered', {answers: {look: {answers: ['As now']}}});
        prepare.mockRestore();
    });

    test('an answer keeps to the file limits of the agent', async () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const upload = jest.spyOn(Client4, 'uploadFile').mockResolvedValue({file_infos: [{id: 'file_1'}]} as any);
        upload.mockClear();
        renderWithContext(
            <AgentPendingRequestDrawer
                request={{
                    id: 'req_limits',
                    run_id: 'run_1',
                    agent_thread_id: 'th_1',
                    kind: 'user_input',
                    status: 'pending',
                    payload: {questions: [{id: 'a', question: 'First?', options: []}, {id: 'b', question: 'Second?', options: []}]},
                    create_at: 100,
                    resolved_at: 0,
                } as AgentRuntimeRequest}
                onRespond={onRespond}
                uploadChannelId='ch_1'
            />,
        );
        const mb = (size: number, name: string) => {
            const file = new File(['x'], name, {type: 'text/plain'});
            Object.defineProperty(file, 'size', {value: size * 1024 * 1024});
            return file;
        };
        const pick = (...files: File[]) => fireEvent.change(screen.getByTestId('agent-drawer-file-input-req_limits'), {target: {files}});
        const submit = screen.getByTestId('agent-request-submit-req_limits');
        const remove = (name: string) => fireEvent.click(screen.getByRole('button', {name: new RegExp(`remove.*${name}`, 'i')}));

        pick(mb(26, 'huge.txt'));
        expect(await screen.findByText(/larger than 25 MB/)).toBeInTheDocument();
        expect(submit).toBeDisabled();
        remove('huge.txt');

        pick(mb(20, 'a1.txt'), mb(20, 'a2.txt'));
        await waitFor(() => expect(submit).toBeEnabled());
        fireEvent.click(submit);

        // Both limits cover all questions of the request together.
        pick(...Array.from({length: 9}, (_, i) => mb(0, `n${i}.txt`)));
        expect(screen.getByRole('alert')).toHaveTextContent('up to 10 files');
        expect(upload).toHaveBeenCalledTimes(2);

        pick(mb(20, 'b1.txt'));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        await waitFor(() => expect(submit).toBeEnabled());
        fireEvent.click(submit);
        expect(screen.getByRole('alert')).toHaveTextContent('up to 50 MB');
        expect(onRespond).not.toHaveBeenCalled();

        // The user can still move between the questions to choose which file to remove.
        fireEvent.click(screen.getByRole('button', {name: 'Previous'}));
        fireEvent.click(submit);
        expect(screen.getByText('b1.txt')).toBeInTheDocument();

        remove('b1.txt');
        pick(mb(10, 'b2.txt'));
        await waitFor(() => expect(submit).toBeEnabled());
        fireEvent.click(submit);
        await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1));
    });

    test.each([
        ['boolean', []],
        ['integer', []],
        ['number', []],
        ['string', [{id: 'more', question: 'More?', options: [], when: [{field: 'n', op: 'eq', value: 'yes'}]}]],
    ])('a %s field takes no files when its exact value matters', (fieldType, otherQuestions) => {
        renderWithContext(
            <AgentPendingRequestDrawer
                request={{
                    id: 'req_typed',
                    run_id: 'run_1',
                    agent_thread_id: 'th_1',
                    kind: 'user_input',
                    status: 'pending',
                    payload: {questions: [{id: 'n', question: 'Value?', options: [], fieldType}, ...otherQuestions]},
                    create_at: 100,
                    resolved_at: 0,
                } as AgentRuntimeRequest}
                onRespond={jest.fn()}
                uploadChannelId='ch_1'
            />,
        );
        expect(screen.getByTestId('agent-drawer-custom-input-req_typed')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-drawer-attach-req_typed')).not.toBeInTheDocument();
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
        const permTechToggle = screen.queryByTestId('agent-request-tech-toggle-req_perm_1');
        if (permTechToggle) {
            fireEvent.click(permTechToggle);
        }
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
        const cmdTechToggle = screen.queryByTestId('agent-request-tech-toggle-req_cmd_1');
        if (cmdTechToggle) {
            fireEvent.click(cmdTechToggle);
        }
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

        const codexPermTechToggle = screen.queryByTestId('agent-request-tech-toggle-req_codex_perm');
        if (codexPermTechToggle) {
            fireEvent.click(codexPermTechToggle);
        }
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

        const patchTechToggle = screen.queryByTestId('agent-request-tech-toggle-req_codex_patch');
        if (patchTechToggle) {
            fireEvent.click(patchTechToggle);
        }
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

        const webFetchTechToggle = screen.queryByTestId('agent-request-tech-toggle-req_webfetch');
        if (webFetchTechToggle) {
            fireEvent.click(webFetchTechToggle);
        }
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
        fireEvent.click(screen.getByTestId('agent-composer-settings-trigger'));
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

        fireEvent.click(screen.getByTestId('agent-composer-settings-trigger'));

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
                providers={[claudeProvider, {...claudeProvider, id: 'second', display_name: 'Marketing'}, unauthCodex]}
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
        expect(screen.getByRole('menuitemradio', {name: /Marketing/i})).toHaveAttribute('aria-checked', 'false');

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

    test('auto-folds large pasted text (>= 32 KiB) into a .txt attachment with hint, and supports Shift+Ctrl/Cmd+V bypass', async () => {
        const onAddFiles = jest.fn();
        const largeText = 'L'.repeat(PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES + 16);

        renderWithContext(
            <AgentComposer
                value=''
                onChange={jest.fn()}
                providers={[claudeProvider]}
                driverKind='claude'
                providerInstanceId='prov_claude'
                model='opus'
                runtimeMode='full-access'
                onProviderChange={jest.fn()}
                onModelChange={jest.fn()}
                onRuntimeModeChange={jest.fn()}
                onSubmit={jest.fn()}
                attachments={[{id: 'a1', name: 'pasted-text.txt'}]}
                onAddFiles={onAddFiles}
            />,
        );

        const textarea = screen.getByTestId('agent-composer-input');

        // Normal paste >= 32 KiB folds into pasted-text-2.txt and shows hint
        fireEvent.paste(textarea, {
            clipboardData: {
                files: [],
                getData: (type: string) => (type === 'text/plain' ? largeText : ''),
            },
        });

        await waitFor(() => {
            expect(onAddFiles).toHaveBeenCalledTimes(1);
        });
        const attachedFiles = onAddFiles.mock.calls[0][0] as File[];
        expect(attachedFiles).toHaveLength(1);
        expect(attachedFiles[0].name).toBe('pasted-text-2.txt');
        expect(attachedFiles[0].type).toBe('text/plain');
        expect(await screen.findByTestId('agent-composer-notice')).toHaveTextContent('pasted-text-2.txt');

        // Holding Shift (Shift+Ctrl+V on non-Mac / jsdom) bypasses auto-folding
        onAddFiles.mockClear();
        fireEvent.keyDown(textarea, {key: 'v', ctrlKey: true, shiftKey: true});
        fireEvent.paste(textarea, {
            clipboardData: {
                files: [],
                getData: (type: string) => (type === 'text/plain' ? largeText : ''),
            },
        });
        expect(onAddFiles).not.toHaveBeenCalled();
    });

    test('shows conversion warning notice when an unsupported HEIC image is dropped and still attaches other files', async () => {
        const originalCreateImageBitmap = globalThis.createImageBitmap;
        globalThis.createImageBitmap = jest.fn().mockRejectedValue(new Error('Unsupported HEIC format'));

        try {
            const onAddFiles = jest.fn();
            const onSubmit = jest.fn();
            const heicFile = new File(['heic-bytes'], 'IMG_99.heic', {type: 'image/heic'});
            const docFile = new File(['hello'], 'brief.txt', {type: 'text/plain'});

            renderWithContext(
                <AgentComposer
                    value='Compare the invoices'
                    onChange={jest.fn()}
                    providers={[claudeProvider]}
                    driverKind='claude'
                    providerInstanceId='prov_claude'
                    model='opus'
                    runtimeMode='full-access'
                    onProviderChange={jest.fn()}
                    onModelChange={jest.fn()}
                    onRuntimeModeChange={jest.fn()}
                    onSubmit={onSubmit}
                    onAddFiles={onAddFiles}
                />,
            );

            const card = screen.getByTestId('agent-composer-input').closest('.AgentComposer__card') as HTMLElement;
            fireEvent.drop(card, {
                dataTransfer: {
                    files: [heicFile, docFile],
                    types: ['Files'],
                },
            });

            await waitFor(() => {
                expect(onAddFiles).toHaveBeenCalledTimes(1);
            });
            expect((onAddFiles.mock.calls[0][0] as File[]).map((f) => f.name)).toEqual(['brief.txt']);
            const notice = await screen.findByTestId('agent-composer-notice');
            expect(notice).toHaveTextContent(/HEIC\/HEIF/i);
            expect(notice).toHaveTextContent('IMG_99.heic');
            expect(screen.getByTestId('agent-composer-send-btn')).toBeDisabled();
            fireEvent.keyDown(screen.getByTestId('agent-composer-input'), {key: 'Enter'});
            expect(onSubmit).not.toHaveBeenCalled();
            fireEvent.click(screen.getByRole('button', {name: 'Continue without this file'}));
            expect(screen.getByTestId('agent-composer-send-btn')).toBeEnabled();
            expect(onSubmit).not.toHaveBeenCalled();
        } finally {
            globalThis.createImageBitmap = originalCreateImageBitmap;
        }
    });

    test('persists drafts per scoped draftKey with debounce, never leaks previous thread text on switch, and leaves clearing to parent after send succeeds', () => {
        window.localStorage.clear();
        clearComposerDraftMemoryCache();
        jest.useFakeTimers();

        try {
            const keyA = buildComposerDraftKey('user_1', 'th_draft_a');
            const keyB = buildComposerDraftKey('user_1', 'th_draft_b');
            saveComposerDraft(keyA, 'Restored quarterly notes');
            saveComposerDraft(keyB, 'Existing thread B draft');

            const onSubmit = jest.fn();
            const Harness: React.FC<{activeKey: string}> = ({activeKey}) => {
                const [boundKey, setBoundKey] = React.useState(activeKey);
                const [val, setVal] = React.useState(() => loadComposerDraft(activeKey));
                if (boundKey !== activeKey) {
                    setBoundKey(activeKey);
                    setVal(loadComposerDraft(activeKey));
                }
                return (
                    <AgentComposer
                        value={val}
                        onChange={setVal}
                        draftKey={activeKey}
                        providers={[claudeProvider]}
                        driverKind='claude'
                        providerInstanceId='prov_claude'
                        model='opus'
                        runtimeMode='full-access'
                        onProviderChange={jest.fn()}
                        onModelChange={jest.fn()}
                        onRuntimeModeChange={jest.fn()}
                        onSubmit={onSubmit}
                    />
                );
            };

            const {rerender} = renderWithContext(<Harness activeKey={keyA}/>);
            const input = screen.getByTestId('agent-composer-input');
            expect(input).toHaveValue('Restored quarterly notes');

            // Edit thread A without waiting for debounce, then switch to thread B:
            // thread A flushes cleanly and thread B keeps its own draft (never overwritten by A).
            fireEvent.change(input, {target: {value: 'Updated quarterly notes'}});
            rerender(<Harness activeKey={keyB}/>);
            expect(loadComposerDraft(keyA)).toBe('Updated quarterly notes');
            expect(loadComposerDraft(keyB)).toBe('Existing thread B draft');
            expect(input).toHaveValue('Existing thread B draft');

            // Clicking Send invokes onSubmit WITHOUT prematurely clearing durable draft (failed send keeps it)
            fireEvent.click(screen.getByTestId('agent-composer-send-btn'));
            expect(onSubmit).toHaveBeenCalledTimes(1);
            expect(loadComposerDraft(keyB)).toBe('Existing thread B draft');

            // Parent clears durable draft once submit succeeds
            clearComposerDraft(keyB);
            expect(loadComposerDraft(keyB)).toBe('');
        } finally {
            jest.useRealTimers();
            clearComposerDraftMemoryCache();
        }
    });

    test('disables Send while image compression is running and discards results if draftKey switches mid-preparation', async () => {
        let resolvePrepare!: (res: imageCompression.PreparedAttachmentFiles) => void;
        const prepareSpy = jest.spyOn(imageCompression, 'prepareFilesForAttachment').mockImplementation(
            () => new Promise<imageCompression.PreparedAttachmentFiles>((resolve) => {
                resolvePrepare = resolve;
            }),
        );

        try {
            const onAddFiles = jest.fn();
            const onSubmit = jest.fn();
            const keyA = buildComposerDraftKey('user_1', 'th_img_a');
            const keyB = buildComposerDraftKey('user_1', 'th_img_b');
            const bigImage = new File(['img-bytes'], 'big-shot.png', {type: 'image/png'});
            const compressedImage = new File(['jpg-bytes'], 'big-shot.jpg', {type: 'image/jpeg'});

            const renderProps = (activeKey: string) => (
                <AgentComposer
                    value='Analyze this screenshot'
                    onChange={jest.fn()}
                    draftKey={activeKey}
                    providers={[claudeProvider]}
                    driverKind='claude'
                    providerInstanceId='prov_claude'
                    model='opus'
                    runtimeMode='full-access'
                    onProviderChange={jest.fn()}
                    onModelChange={jest.fn()}
                    onRuntimeModeChange={jest.fn()}
                    onSubmit={onSubmit}
                    onAddFiles={onAddFiles}
                />
            );

            const {rerender} = renderWithContext(renderProps(keyA));
            const sendBtn = screen.getByTestId('agent-composer-send-btn');
            expect(sendBtn).toBeEnabled();

            // Drop file -> Send is immediately disabled while prepareFilesForAttachment is in flight
            const card = screen.getByTestId('agent-composer-input').closest('.AgentComposer__card') as HTMLElement;
            fireEvent.drop(card, {
                dataTransfer: {
                    files: [bigImage],
                    types: ['Files'],
                },
            });

            expect(prepareSpy).toHaveBeenCalledTimes(1);
            expect(sendBtn).toBeDisabled();
            fireEvent.keyDown(screen.getByTestId('agent-composer-input'), {key: 'Enter'});
            expect(onSubmit).not.toHaveBeenCalled();

            // Finish preparation on same thread -> onAddFiles called and Send re-enabled
            await act(async () => {
                resolvePrepare({files: [compressedImage], warnings: [], compressedCount: 1});
                await Promise.resolve();
            });
            expect(onAddFiles).toHaveBeenCalledWith([compressedImage]);
            expect(sendBtn).toBeEnabled();

            // Start a second preparation on thread A, then switch to thread B BEFORE it finishes
            onAddFiles.mockClear();
            fireEvent.drop(card, {
                dataTransfer: {
                    files: [bigImage],
                    types: ['Files'],
                },
            });
            expect(sendBtn).toBeDisabled();

            rerender(renderProps(keyB));
            expect(sendBtn).toBeEnabled();

            // Stale preparation from thread A finishes -> results must be discarded
            await act(async () => {
                resolvePrepare({files: [compressedImage], warnings: [], compressedCount: 1});
                await Promise.resolve();
            });
            expect(onAddFiles).not.toHaveBeenCalled();
            expect(screen.queryByTestId('agent-composer-notice')).not.toBeInTheDocument();
        } finally {
            prepareSpy.mockRestore();
        }
    });

    test('listens for bettermost:agent-cite custom event, inserts markdown blockquote, and focuses textarea', () => {
        const Harness: React.FC<{initial?: string}> = ({initial = ''}) => {
            const [val, setVal] = React.useState(initial);
            return (
                <AgentComposer
                    value={val}
                    onChange={setVal}
                    providers={[claudeProvider]}
                    driverKind='claude'
                    providerInstanceId='prov_claude'
                    model='opus'
                    runtimeMode='full-access'
                    onProviderChange={jest.fn()}
                    onModelChange={jest.fn()}
                    onRuntimeModeChange={jest.fn()}
                    onSubmit={jest.fn()}
                />
            );
        };

        renderWithContext(<Harness initial='Please revise this part:'/>);
        const input = screen.getByTestId('agent-composer-input');
        expect(document.activeElement).not.toBe(input);

        act(() => {
            window.dispatchEvent(new CustomEvent(AGENT_CITE_EVENT, {
                detail: {quote: 'Line one of quote\nLine two of quote', sourceId: 'post_1'},
            }));
        });

        expect(input).toHaveValue('Please revise this part:\n\n> Line one of quote\n> Line two of quote\n\n');
        expect(document.activeElement).toBe(input);
    });

    describe('disabled action tooltips', () => {
        const baseProps = {
            value: 'Analyze the report',
            onChange: jest.fn(),
            providers: [claudeProvider],
            driverKind: 'claude' as const,
            providerInstanceId: 'prov_claude',
            model: 'opus',
            runtimeMode: 'full-access' as const,
            onProviderChange: jest.fn(),
            onModelChange: jest.fn(),
            onRuntimeModeChange: jest.fn(),
            onSubmit: jest.fn(),
        };

        test('shows blocking reason tooltip on disabled Send button for sendBlockedReason, empty draft, uploads, errors, and submitting', async () => {
            const {rerender} = renderWithContext(
                <AgentComposer
                    {...baseProps}
                    sendBlocked={true}
                    sendBlockedReason='Connection lost, reconnecting…'
                />,
            );

            const sendBtn = screen.getByTestId('agent-composer-send-btn');
            const sendWrap = screen.getByTestId('agent-composer-send-btn-tooltip-wrap');
            expect(sendBtn).toBeDisabled();
            expect(sendBtn).toHaveAttribute('aria-label', 'Send message: Connection lost, reconnecting…');
            expect(sendWrap).toHaveAttribute('tabindex', '0');

            fireEvent.focus(sendWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Connection lost, reconnecting…');
            fireEvent.blur(sendWrap);

            // Empty draft
            rerender(
                <AgentComposer
                    {...baseProps}
                    value=''
                />,
            );
            expect(sendBtn).toBeDisabled();
            fireEvent.focus(sendWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Type a message to send');
            fireEvent.blur(sendWrap);

            // Uploading attachment
            rerender(
                <AgentComposer
                    {...baseProps}
                    attachments={[{id: 'a1', name: 'report.pdf', uploading: true}]}
                />,
            );
            expect(sendBtn).toBeDisabled();
            fireEvent.focus(sendWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Wait for attachments to finish uploading');
            fireEvent.blur(sendWrap);

            // Attachment error
            rerender(
                <AgentComposer
                    {...baseProps}
                    attachments={[{id: 'a1', name: 'report.pdf', error: 'Upload failed'}]}
                />,
            );
            expect(sendBtn).toBeDisabled();
            fireEvent.focus(sendWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Remove the failed attachment before sending');
            fireEvent.blur(sendWrap);

            // Submitting
            rerender(
                <AgentComposer
                    {...baseProps}
                    isSubmitting={true}
                />,
            );
            expect(sendBtn).toBeDisabled();
            fireEvent.focus(sendWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Sending…');
            fireEvent.blur(sendWrap);

            // Enabled state removes tabIndex from wrapper and shows normal shortcut tooltip
            rerender(<AgentComposer {...baseProps}/>);
            expect(sendBtn).toBeEnabled();
            expect(sendWrap).not.toHaveAttribute('tabindex');
            fireEvent.focus(sendBtn);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Send (Enter)');
        });

        test('exposes blocking reason tooltips on disabled Queue and Guide buttons while running', async () => {
            const onQueue = jest.fn();
            const onSteer = jest.fn();
            const {rerender} = renderWithContext(
                <AgentComposer
                    {...baseProps}
                    isRunning={true}
                    supportsSteer={true}
                    onQueue={onQueue}
                    onSteer={onSteer}
                    sendBlocked={true}
                    sendBlockedReason='Connection lost, reconnecting…'
                />,
            );

            const queueBtn = screen.getByTestId('agent-composer-queue-btn');
            const steerBtn = screen.getByTestId('agent-composer-steer-btn');
            const queueWrap = screen.getByTestId('agent-composer-queue-btn-tooltip-wrap');
            const steerWrap = screen.getByTestId('agent-composer-steer-btn-tooltip-wrap');

            expect(queueBtn).toBeDisabled();
            expect(steerBtn).toBeDisabled();
            expect(queueBtn).toHaveAttribute('aria-label', 'Queue: Connection lost, reconnecting…');
            expect(steerBtn).toHaveAttribute('aria-label', 'Guide: Connection lost, reconnecting…');

            fireEvent.focus(queueWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Connection lost, reconnecting…');
            fireEvent.blur(queueWrap);

            fireEvent.focus(steerWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Connection lost, reconnecting…');
            fireEvent.blur(steerWrap);

            // Keyboard shortcuts are also blocked while sendBlocked is true
            const input = screen.getByTestId('agent-composer-input');
            fireEvent.keyDown(input, {key: 'Enter'});
            fireEvent.keyDown(input, {key: 'Enter', metaKey: true});
            expect(onQueue).not.toHaveBeenCalled();
            expect(onSteer).not.toHaveBeenCalled();

            // When attachments are present while running, Guide explains files must use Queue
            rerender(
                <AgentComposer
                    {...baseProps}
                    isRunning={true}
                    supportsSteer={true}
                    onQueue={onQueue}
                    onSteer={onSteer}
                    attachments={[{id: 'f1', name: 'notes.pdf', fileId: 'file_1'}]}
                />,
            );
            expect(queueBtn).toBeEnabled();
            expect(steerBtn).toBeDisabled();
            fireEvent.focus(steerWrap);
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Attachments can only be sent with Queue');
        });
    });
});
