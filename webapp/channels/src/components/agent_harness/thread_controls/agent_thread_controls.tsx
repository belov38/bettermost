// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {
    CheckIcon,
    CloseIcon,
    FolderOutlineIcon,
    PencilOutlineIcon,
    RobotHappyIcon,
    SendIcon,
} from '@mattermost/compass-icons/components';
import type {AgentDriverKind, AgentRuntimeMode} from '@mattermost/types/agent_harness';

import {getChannel} from 'mattermost-redux/selectors/entities/channels';

import {
    cancelAgentTurn,
    fetchHarnessProviders,
    fetchHarnessThreadDetail,
    steerAgentThread,
    unarchiveHarnessThread,
    updateHarnessThread,
} from 'actions/agent_harness';
import {
    getAgentProviderForThread,
    getAgentProviders,
    getAgentThreadForContext,
    getAgentThreadStatus,
    isAgentHarnessEnabled,
    isAgentThreadRunning,
} from 'selectors/views/agent_harness';

import Constants from 'utils/constants';

import type {DispatchFunc, GlobalState} from 'types/store';

import './agent_thread_controls.scss';

export type Props = {
    channelId: string;
    rootPostId?: string;
    compact?: boolean;
};

const ALL_DRIVER_KINDS: AgentDriverKind[] = ['codex', 'claude', 'opencode'];

const ALL_RUNTIME_MODES: AgentRuntimeMode[] = [
    'approval-required',
    'auto-accept-edits',
    'auto',
    'full-access',
];

const AgentThreadControls: React.FC<Props> = ({
    channelId,
    rootPostId,
    compact = false,
}) => {
    const dispatch = useDispatch<DispatchFunc>();
    const {formatMessage} = useIntl();

    const enabled = useSelector(isAgentHarnessEnabled);
    const channel = useSelector((state: GlobalState) => getChannel(state, channelId));
    const isChannelHeaderNonDM = !rootPostId && Boolean(channel) && channel.type !== Constants.DM_CHANNEL;
    const thread = useSelector((state: GlobalState) => (
        enabled && !isChannelHeaderNonDM ? getAgentThreadForContext(state, channelId, rootPostId) : undefined
    ));
    const providers = useSelector(getAgentProviders);
    const matchedProvider = useSelector((state: GlobalState) => (
        thread ? getAgentProviderForThread(state, thread) : undefined
    ));
    const status = useSelector((state: GlobalState) => (
        thread ? getAgentThreadStatus(state, thread.id) : 'idle'
    ));
    const isRunning = useSelector((state: GlobalState) => (
        thread ? isAgentThreadRunning(state, thread.id) : false
    ));

    const [editingCwd, setEditingCwd] = useState(false);
    const [cwdDraft, setCwdDraft] = useState('');
    const [steerText, setSteerText] = useState('');
    const [saving, setSaving] = useState(false);
    const [steering, setSteering] = useState(false);
    const [cancelling, setCancelling] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [feedbackText, setFeedbackText] = useState<string | null>(null);
    const [prevThreadId, setPrevThreadId] = useState<string | undefined>(thread?.id);

    // Reset transient inline UI when switching to another thread (during render per React guidance).
    if (thread?.id !== prevThreadId) {
        setPrevThreadId(thread?.id);
        setEditingCwd(false);
        setCwdDraft('');
        setSteerText('');
        setErrorText(null);
        setFeedbackText(null);
    }

    useEffect(() => {
        if (!enabled || !thread?.id) {
            return;
        }
        dispatch(fetchHarnessThreadDetail(thread.id));
        if (providers.length === 0) {
            dispatch(fetchHarnessProviders());
        }
    }, [dispatch, enabled, thread?.id, providers.length]);

    const availableRuntimeModes = useMemo<AgentRuntimeMode[]>(() => {
        const supported = matchedProvider?.capabilities?.runtime_modes;
        if (supported && supported.length > 0) {
            return supported;
        }
        return ALL_RUNTIME_MODES;
    }, [matchedProvider]);

    const supportsSteer = matchedProvider ? matchedProvider.capabilities.supports_steer : true;

    const patchThread = useCallback(async (patch: Parameters<typeof updateHarnessThread>[1]) => {
        if (!thread) {
            return;
        }
        setSaving(true);
        setErrorText(null);
        setFeedbackText(null);
        const res = await dispatch(updateHarnessThread(thread.id, patch));
        setSaving(false);
        if (res.error) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.thread_controls.update_error',
                    defaultMessage: 'Failed to update thread settings.',
                }),
            );
        }
    }, [dispatch, formatMessage, thread]);

    if (!enabled || !thread) {
        return null;
    }

    const isArchived = thread.archived_at > 0;

    const handleDriverChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
        const value = e.target.value;
        const provider = providers.find((p) => p.id === value || p.driver_kind === value);
        if (provider) {
            const defModel = provider.models?.find((m) => m.is_default)?.id ?? provider.models?.[0]?.id ?? '';
            patchThread({
                driver_kind: provider.driver_kind,
                provider_instance_id: provider.id,
                model: defModel,
            });
            return;
        }
        patchThread({
            driver_kind: value as AgentDriverKind,
            model: '',
        });
    };

    const handleModelChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
        patchThread({model: e.target.value});
    };

    const handleRuntimeModeChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
        patchThread({runtime_mode: e.target.value as AgentRuntimeMode});
    };

    const handleStartEditCwd = () => {
        setCwdDraft(thread.cwd || '');
        setEditingCwd(true);
        setErrorText(null);
    };

    const handleSaveCwd = async (e: React.FormEvent) => {
        e.preventDefault();
        await patchThread({cwd: cwdDraft.trim()});
        setEditingCwd(false);
    };

    const handleUnarchive = async () => {
        setSaving(true);
        setErrorText(null);
        const res = await dispatch(unarchiveHarnessThread(thread.id));
        setSaving(false);
        if (res.error) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.thread_controls.unarchive_error',
                    defaultMessage: 'Failed to unarchive thread.',
                }),
            );
        }
    };

    const handleSteerSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const message = steerText.trim();
        if (!message) {
            return;
        }
        setSteering(true);
        setErrorText(null);
        setFeedbackText(null);
        const res = await dispatch(steerAgentThread(thread.id, message));
        setSteering(false);
        if (res.error) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.steer.error',
                    defaultMessage: 'Failed to send steer instruction.',
                }),
            );
            return;
        }
        setSteerText('');
        setFeedbackText(formatMessage({
            id: 'agent_harness.steer.sent',
            defaultMessage: 'Steer sent to active run.',
        }));
    };

    const handleStop = async () => {
        setCancelling(true);
        setErrorText(null);
        const res = await dispatch(cancelAgentTurn('', thread.id));
        setCancelling(false);
        if (res.error) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.thread_controls.stop_error',
                    defaultMessage: 'Failed to stop active run.',
                }),
            );
        }
    };

    const providerValue = matchedProvider ? matchedProvider.id : thread.driver_kind;
    const defaultModelLabel = formatMessage({
        id: 'agent_harness.thread_controls.default_model',
        defaultMessage: 'Default model',
    });
    const defaultCwdPath = '/workspace';
    const displayCwd = thread.cwd || defaultCwdPath;

    return (
        <div
            className={classNames('AgentThreadControls', {
                'AgentThreadControls--compact': compact,
            })}
            data-testid={`agent-thread-controls-${thread.id}`}
        >
            <div className='AgentThreadControls__row'>
                <div className='AgentThreadControls__identity'>
                    <RobotHappyIcon size={15}/>
                    <span
                        className={`AgentThreadControls__status AgentThreadControls__status--${status}`}
                        role='status'
                        data-testid='agent-thread-controls-status'
                    >
                        {status.replace(/_/g, ' ')}
                    </span>
                    {isArchived && (
                        <>
                            <span className='AgentThreadControls__archivedTag'>
                                <FormattedMessage
                                    id='agent_harness.thread_controls.archived'
                                    defaultMessage='Archived'
                                />
                            </span>
                            <button
                                type='button'
                                className='btn btn-tertiary btn-xs'
                                disabled={saving}
                                onClick={handleUnarchive}
                                data-testid='agent-thread-controls-unarchive'
                            >
                                <FormattedMessage
                                    id='agent_harness.thread_controls.unarchive'
                                    defaultMessage='Unarchive'
                                />
                            </button>
                        </>
                    )}
                </div>

                <div className='AgentThreadControls__controls'>
                    <select
                        className='AgentThreadControls__select'
                        value={providerValue}
                        onChange={handleDriverChange}
                        disabled={saving || isArchived}
                        aria-label={formatMessage({
                            id: 'agent_harness.thread_controls.provider',
                            defaultMessage: 'Agent provider',
                        })}
                        data-testid='agent-thread-controls-provider'
                    >
                        {providers.length > 0 ? (
                            providers.map((prov) => (
                                <option
                                    key={prov.id}
                                    value={prov.id}
                                >
                                    {prov.display_name || prov.driver_kind}
                                </option>
                            ))
                        ) : (
                            ALL_DRIVER_KINDS.map((kind) => (
                                <option
                                    key={kind}
                                    value={kind}
                                >
                                    {kind}
                                </option>
                            ))
                        )}
                    </select>

                    <select
                        className='AgentThreadControls__select'
                        value={thread.model || ''}
                        onChange={handleModelChange}
                        disabled={saving || isArchived}
                        aria-label={formatMessage({
                            id: 'agent_harness.thread_controls.model',
                            defaultMessage: 'Agent model',
                        })}
                        data-testid='agent-thread-controls-model'
                    >
                        <option value=''>
                            {defaultModelLabel}
                        </option>
                        {(matchedProvider?.models ?? []).map((m) => (
                            <option
                                key={m.id}
                                value={m.id}
                            >
                                {m.display_name || m.id}
                            </option>
                        ))}
                        {thread.model && !(matchedProvider?.models ?? []).some((m) => m.id === thread.model) && (
                            <option value={thread.model}>{thread.model}</option>
                        )}
                    </select>

                    <select
                        className='AgentThreadControls__select'
                        value={thread.runtime_mode || 'auto'}
                        onChange={handleRuntimeModeChange}
                        disabled={saving || isArchived}
                        aria-label={formatMessage({
                            id: 'agent_harness.thread_controls.runtime_mode',
                            defaultMessage: 'Runtime mode',
                        })}
                        data-testid='agent-thread-controls-runtime-mode'
                    >
                        {availableRuntimeModes.map((mode) => (
                            <option
                                key={mode}
                                value={mode}
                            >
                                {mode}
                            </option>
                        ))}
                    </select>

                    {editingCwd ? (
                        <form
                            className='AgentThreadControls__cwdForm'
                            onSubmit={handleSaveCwd}
                            data-testid='agent-thread-controls-cwd-form'
                        >
                            <input
                                type='text'
                                className='AgentThreadControls__cwdInput'
                                value={cwdDraft}
                                onChange={(e) => setCwdDraft(e.target.value)}
                                placeholder={defaultCwdPath}
                                aria-label={formatMessage({
                                    id: 'agent_harness.thread_controls.cwd_input',
                                    defaultMessage: 'Working directory',
                                })}
                                disabled={saving}
                                data-testid='agent-thread-controls-cwd-input'
                            />
                            <button
                                type='submit'
                                className='AgentThreadControls__iconBtn'
                                disabled={saving}
                                aria-label={formatMessage({
                                    id: 'agent_harness.thread_controls.save_cwd',
                                    defaultMessage: 'Save working directory',
                                })}
                                data-testid='agent-thread-controls-cwd-save'
                            >
                                <CheckIcon size={14}/>
                            </button>
                            <button
                                type='button'
                                className='AgentThreadControls__iconBtn'
                                onClick={() => setEditingCwd(false)}
                                aria-label={formatMessage({
                                    id: 'agent_harness.thread_controls.cancel_cwd',
                                    defaultMessage: 'Cancel editing working directory',
                                })}
                                data-testid='agent-thread-controls-cwd-cancel'
                            >
                                <CloseIcon size={14}/>
                            </button>
                        </form>
                    ) : (
                        <button
                            type='button'
                            className='AgentThreadControls__cwdChip'
                            onClick={handleStartEditCwd}
                            disabled={saving || isArchived}
                            title={thread.cwd || formatMessage({id: 'agent_harness.thread_controls.set_cwd', defaultMessage: 'Set working directory'})}
                            data-testid='agent-thread-controls-cwd-btn'
                        >
                            <FolderOutlineIcon size={13}/>
                            <span className='AgentThreadControls__cwdText'>
                                {displayCwd}
                            </span>
                            <PencilOutlineIcon size={12}/>
                        </button>
                    )}
                </div>
            </div>

            {isRunning && !isArchived && (
                <div
                    className='AgentThreadControls__activeBar'
                    data-testid='agent-thread-controls-active-bar'
                >
                    {supportsSteer && (
                        <form
                            className='AgentThreadControls__steerForm'
                            onSubmit={handleSteerSubmit}
                            data-testid='agent-thread-controls-steer-form'
                        >
                            <input
                                type='text'
                                className='AgentThreadControls__steerInput'
                                value={steerText}
                                onChange={(e) => setSteerText(e.target.value)}
                                placeholder={formatMessage({
                                    id: 'agent_harness.steer.placeholder',
                                    defaultMessage: 'Steer the running agent mid-turn...',
                                })}
                                aria-label={formatMessage({
                                    id: 'agent_harness.steer.input_label',
                                    defaultMessage: 'Mid-turn steer instruction',
                                })}
                                disabled={steering}
                                data-testid='agent-thread-controls-steer-input'
                            />
                            <button
                                type='submit'
                                className='btn btn-primary btn-xs AgentThreadControls__steerBtn'
                                disabled={steering || !steerText.trim()}
                                data-testid='agent-thread-controls-steer-submit'
                            >
                                <SendIcon size={13}/>
                                <FormattedMessage
                                    id='agent_harness.steer.send'
                                    defaultMessage='Steer'
                                />
                            </button>
                        </form>
                    )}
                    <button
                        type='button'
                        className='btn btn-danger btn-xs AgentThreadControls__stopBtn'
                        disabled={cancelling}
                        onClick={handleStop}
                        data-testid='agent-thread-controls-stop'
                    >
                        <FormattedMessage
                            id='agent_harness.post.stop'
                            defaultMessage='Stop'
                        />
                    </button>
                </div>
            )}

            {errorText && (
                <div
                    className='AgentThreadControls__alert AgentThreadControls__alert--error'
                    role='alert'
                    data-testid='agent-thread-controls-error'
                >
                    {errorText}
                </div>
            )}

            {feedbackText && (
                <div
                    className='AgentThreadControls__alert AgentThreadControls__alert--success'
                    role='status'
                    data-testid='agent-thread-controls-feedback'
                >
                    {feedbackText}
                </div>
            )}
        </div>
    );
};

export default AgentThreadControls;
