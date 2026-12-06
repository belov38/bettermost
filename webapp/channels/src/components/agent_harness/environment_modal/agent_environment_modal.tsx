// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {
    KeyVariantIcon,
    PauseIcon,
    PlayOutlineIcon,
    RefreshIcon,
    RobotHappyIcon,
    TrashCanOutlineIcon,
} from '@mattermost/compass-icons/components';
import {GenericModal} from '@mattermost/components';
import type {AgentDriverKind, AgentRuntimeMode} from '@mattermost/types/agent_harness';

import {getAgents} from 'mattermost-redux/actions/agents';
import {getAgents as getAgentsSelector} from 'mattermost-redux/selectors/entities/agents';

import {
    deleteHarnessEnvironment,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessSecretKeys,
    fetchHarnessThreads,
    probeHarnessProviders,
    recreateHarnessEnvironment,
    suspendHarnessEnvironment,
    syncHarnessSecrets,
    updateHarnessThread,
    wakeHarnessEnvironment,
} from 'actions/agent_harness';
import {
    getAgentEnvironment,
    getAgentProviders,
    getAgentSecretKeys,
    getAgentThreads,
    isAgentSecretsSupported,
} from 'selectors/views/agent_harness';

import type {DispatchFunc, GlobalState} from 'types/store';

import './agent_environment_modal.scss';

export type Props = {
    onExited: () => void;
};

type SectionTab = 'environment' | 'secrets' | 'providers';

const SECRET_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

const RUNTIME_MODES: AgentRuntimeMode[] = [
    'approval-required',
    'auto-accept-edits',
    'auto',
    'full-access',
];

function formatTimestamp(ms: number | undefined): string {
    if (!ms || ms <= 0) {
        return '—';
    }
    try {
        return new Date(ms).toLocaleString();
    } catch {
        return String(ms);
    }
}

const AgentEnvironmentModal: React.FC<Props> = ({onExited}) => {
    const dispatch = useDispatch<DispatchFunc>();
    const {formatMessage} = useIntl();

    const environment = useSelector(getAgentEnvironment);
    const providers = useSelector(getAgentProviders);
    const secretKeys = useSelector(getAgentSecretKeys);
    const secretsSupported = useSelector(isAgentSecretsSupported);
    const threads = useSelector(getAgentThreads);
    const agents = useSelector((state: GlobalState) => getAgentsSelector(state));

    const [activeTab, setActiveTab] = useState<SectionTab>('environment');
    const [loading, setLoading] = useState(true);
    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [confirmAction, setConfirmAction] = useState<'recreate' | 'delete' | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [statusMessage, setStatusMessage] = useState<string | null>(null);

    // Secrets form state (write-only; values are cleared immediately after submit)
    const [newSecretKey, setNewSecretKey] = useState('');
    const [newSecretValue, setNewSecretValue] = useState('');

    // Thread configuration selection
    const [selectedThreadId, setSelectedThreadId] = useState<string>('');
    const [selectedDriver, setSelectedDriver] = useState<AgentDriverKind>('codex');
    const [selectedModel, setSelectedModel] = useState<string>('');
    const [selectedRuntimeMode, setSelectedRuntimeMode] = useState<AgentRuntimeMode>('auto');

    const loadAll = useCallback(async () => {
        setLoading(true);
        setErrorMessage(null);
        const [envRes] = await Promise.all([
            dispatch(fetchHarnessEnvironment()),
            dispatch(fetchHarnessProviders()),
            dispatch(fetchHarnessSecretKeys()),
            dispatch(fetchHarnessThreads(false)),
            dispatch(getAgents()),
        ]);
        if (envRes.error) {
            setErrorMessage((envRes.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.modal.load_error',
                defaultMessage: 'Failed to load agent environment.',
            }));
        }
        setLoading(false);
    }, [dispatch, formatMessage]);

    useEffect(() => {
        loadAll();
    }, [loadAll]);

    useEffect(() => {
        if (!selectedThreadId && threads.length > 0) {
            const first = threads[0];
            setSelectedThreadId(first.id);
            setSelectedDriver(first.driver_kind);
            setSelectedModel(first.model ?? '');
            setSelectedRuntimeMode(first.runtime_mode ?? 'auto');
        }
    }, [threads, selectedThreadId]);

    const activeProvider = useMemo(
        () => providers.find((p) => p.driver_kind === selectedDriver) ?? providers[0],
        [providers, selectedDriver],
    );

    const runAction = async (
        name: string,
        fn: () => Promise<{error?: unknown}>,
        successMsg?: string,
    ) => {
        setBusyAction(name);
        setErrorMessage(null);
        setStatusMessage(null);
        setConfirmAction(null);
        const res = await fn();
        setBusyAction(null);
        if (res.error) {
            setErrorMessage((res.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.modal.action_error',
                defaultMessage: 'Operation failed. Please try again.',
            }));
            return false;
        }
        if (successMsg) {
            setStatusMessage(successMsg);
        }
        return true;
    };

    const handleWake = () => {
        runAction(
            'wake',
            () => dispatch(wakeHarnessEnvironment()),
            formatMessage({id: 'agent_harness.modal.waking', defaultMessage: 'Environment wake requested.'}),
        );
    };

    const handleSuspend = () => {
        runAction(
            'suspend',
            () => dispatch(suspendHarnessEnvironment(false)),
            formatMessage({id: 'agent_harness.modal.suspended', defaultMessage: 'Environment suspended.'}),
        );
    };

    const handleRecreate = async () => {
        const ok = await runAction(
            'recreate',
            () => dispatch(recreateHarnessEnvironment()),
            formatMessage({id: 'agent_harness.modal.recreated', defaultMessage: 'Environment recreated.'}),
        );
        if (ok) {
            dispatch(fetchHarnessProviders());
            dispatch(fetchHarnessSecretKeys());
        }
    };

    const handleDelete = () => {
        runAction(
            'delete',
            () => dispatch(deleteHarnessEnvironment()),
            formatMessage({id: 'agent_harness.modal.deleted', defaultMessage: 'Environment deleted.'}),
        );
    };

    const handleSaveSecret = async (e: React.FormEvent) => {
        e.preventDefault();
        const key = newSecretKey.trim().toUpperCase();
        if (!SECRET_KEY_RE.test(key)) {
            setErrorMessage(formatMessage({
                id: 'agent_harness.secrets.invalid_key',
                defaultMessage: 'Secret key must be uppercase letters, numbers, and underscores (e.g. OPENAI_API_KEY).',
            }));
            return;
        }
        if (!newSecretValue) {
            setErrorMessage(formatMessage({
                id: 'agent_harness.secrets.empty_value',
                defaultMessage: 'Secret value cannot be empty.',
            }));
            return;
        }
        const ok = await runAction(
            'secret-save',
            () => dispatch(syncHarnessSecrets({[key]: newSecretValue}, [])),
            formatMessage({id: 'agent_harness.secrets.saved', defaultMessage: 'Secret saved.'}),
        );
        if (ok) {
            setNewSecretKey('');
            setNewSecretValue('');
        }
    };

    const handleDeleteSecret = (key: string) => {
        runAction(
            `secret-del-${key}`,
            () => dispatch(syncHarnessSecrets({}, [key])),
            formatMessage({id: 'agent_harness.secrets.deleted', defaultMessage: 'Secret removed.'}),
        );
    };

    const probeTimerRef = React.useRef<number | null>(null);
    useEffect(() => {
        return () => {
            if (probeTimerRef.current !== null) {
                window.clearTimeout(probeTimerRef.current);
            }
        };
    }, []);

    const handleProbeProviders = async () => {
        const ok = await runAction(
            'probe',
            () => dispatch(probeHarnessProviders()),
            formatMessage({id: 'agent_harness.providers.probe_requested', defaultMessage: 'Provider re-probe requested.'}),
        );
        if (ok) {
            // Live results arrive via the providers.probed WS event; bounded fallback refetch covers missed events.
            if (probeTimerRef.current !== null) {
                window.clearTimeout(probeTimerRef.current);
            }
            probeTimerRef.current = window.setTimeout(() => {
                probeTimerRef.current = null;
                dispatch(fetchHarnessProviders());
            }, 3500);
        }
    };

    const handleThreadSelectChange = (threadId: string) => {
        setSelectedThreadId(threadId);
        const found = threads.find((t) => t.id === threadId);
        if (found) {
            setSelectedDriver(found.driver_kind);
            setSelectedModel(found.model ?? '');
            setSelectedRuntimeMode(found.runtime_mode ?? 'auto');
        }
    };

    const handleApplyThreadConfig = () => {
        if (!selectedThreadId) {
            return;
        }
        const matchedProvider = providers.find((p) => p.driver_kind === selectedDriver);
        runAction(
            'thread-update',
            () => dispatch(updateHarnessThread(selectedThreadId, {
                driver_kind: selectedDriver,
                provider_instance_id: matchedProvider?.id ?? '',
                model: selectedModel,
                runtime_mode: selectedRuntimeMode,
            })),
            formatMessage({id: 'agent_harness.providers.thread_updated', defaultMessage: 'Thread agent settings updated.'}),
        );
    };

    return (
        <GenericModal
            id='agentEnvironmentModal'
            className='AgentEnvironmentModal'
            modalHeaderText={
                <span className='AgentEnvironmentModal__headerTitle'>
                    <RobotHappyIcon size={20}/>
                    <FormattedMessage
                        id='agent_harness.modal.title'
                        defaultMessage='AI Agent Environment'
                    />
                </span>
            }
            onExited={onExited}
            compassDesign={true}
            bodyPadding={false}
        >
            <div
                className='AgentEnvironmentModal__body'
                data-testid='agent-environment-modal'
            >
                <div
                    className='AgentEnvironmentModal__tabs'
                    role='tablist'
                >
                    <button
                        type='button'
                        role='tab'
                        aria-selected={activeTab === 'environment'}
                        className={`AgentEnvironmentModal__tab ${activeTab === 'environment' ? 'AgentEnvironmentModal__tab--active' : ''}`}
                        onClick={() => setActiveTab('environment')}
                        data-testid='agent-env-tab-environment'
                    >
                        <FormattedMessage
                            id='agent_harness.modal.tab.environment'
                            defaultMessage='Environment'
                        />
                    </button>
                    <button
                        type='button'
                        role='tab'
                        aria-selected={activeTab === 'secrets'}
                        className={`AgentEnvironmentModal__tab ${activeTab === 'secrets' ? 'AgentEnvironmentModal__tab--active' : ''}`}
                        onClick={() => setActiveTab('secrets')}
                        data-testid='agent-env-tab-secrets'
                    >
                        <KeyVariantIcon size={14}/>
                        <FormattedMessage
                            id='agent_harness.modal.tab.secrets'
                            defaultMessage='API Keys & Secrets'
                        />
                    </button>
                    <button
                        type='button'
                        role='tab'
                        aria-selected={activeTab === 'providers'}
                        className={`AgentEnvironmentModal__tab ${activeTab === 'providers' ? 'AgentEnvironmentModal__tab--active' : ''}`}
                        onClick={() => setActiveTab('providers')}
                        data-testid='agent-env-tab-providers'
                    >
                        <FormattedMessage
                            id='agent_harness.modal.tab.providers'
                            defaultMessage='Providers & Models'
                        />
                    </button>
                </div>

                {errorMessage && (
                    <div
                        className='AgentEnvironmentModal__alert AgentEnvironmentModal__alert--error'
                        role='alert'
                    >
                        {errorMessage}
                    </div>
                )}

                {statusMessage && (
                    <div
                        className='AgentEnvironmentModal__alert AgentEnvironmentModal__alert--success'
                        role='status'
                    >
                        {statusMessage}
                    </div>
                )}

                {loading ? (
                    <div className='AgentEnvironmentModal__loading'>
                        <FormattedMessage
                            id='agent_harness.modal.loading'
                            defaultMessage='Loading environment details...'
                        />
                    </div>
                ) : (
                    <div className='AgentEnvironmentModal__content'>
                        {activeTab === 'environment' && (
                            <div className='AgentEnvironmentModal__section'>
                                {environment ? (
                                    <>
                                        <div className='AgentEnvironmentModal__statusCard'>
                                            <div className='AgentEnvironmentModal__statusHeader'>
                                                <div>
                                                    <div className='AgentEnvironmentModal__envName'>
                                                        {environment.name || environment.id}
                                                    </div>
                                                    <div className='AgentEnvironmentModal__envSub'>
                                                        {environment.provisioner_kind}
                                                        {environment.workspace_root ? ` · ${environment.workspace_root}` : ''}
                                                    </div>
                                                </div>
                                                <span
                                                    className={`AgentEnvironmentModal__statusBadge AgentEnvironmentModal__statusBadge--${environment.status}`}
                                                    data-testid='agent-env-status-badge'
                                                >
                                                    {environment.status}
                                                </span>
                                            </div>
                                            <dl className='AgentEnvironmentModal__metaGrid'>
                                                <div>
                                                    <dt>
                                                        <FormattedMessage
                                                            id='agent_harness.modal.last_heartbeat'
                                                            defaultMessage='Last heartbeat'
                                                        />
                                                    </dt>
                                                    <dd>{formatTimestamp(environment.last_heartbeat_at)}</dd>
                                                </div>
                                                <div>
                                                    <dt>
                                                        <FormattedMessage
                                                            id='agent_harness.modal.last_activity'
                                                            defaultMessage='Last activity'
                                                        />
                                                    </dt>
                                                    <dd>{formatTimestamp(environment.last_activity_at)}</dd>
                                                </div>
                                                <div>
                                                    <dt>
                                                        <FormattedMessage
                                                            id='agent_harness.modal.idle_suspend'
                                                            defaultMessage='Idle suspend'
                                                        />
                                                    </dt>
                                                    <dd>{`${environment.idle_suspend_minutes}m`}</dd>
                                                </div>
                                            </dl>
                                        </div>

                                        <div className='AgentEnvironmentModal__actions'>
                                            <button
                                                type='button'
                                                className='btn btn-primary btn-sm'
                                                disabled={busyAction !== null || environment.status === 'ready'}
                                                onClick={handleWake}
                                                data-testid='agent-env-wake-btn'
                                            >
                                                <PlayOutlineIcon size={15}/>
                                                <FormattedMessage
                                                    id='agent_harness.modal.wake'
                                                    defaultMessage='Wake'
                                                />
                                            </button>
                                            <button
                                                type='button'
                                                className='btn btn-tertiary btn-sm'
                                                disabled={busyAction !== null || environment.status === 'suspended'}
                                                onClick={handleSuspend}
                                                data-testid='agent-env-suspend-btn'
                                            >
                                                <PauseIcon size={15}/>
                                                <FormattedMessage
                                                    id='agent_harness.modal.suspend'
                                                    defaultMessage='Suspend'
                                                />
                                            </button>
                                            <button
                                                type='button'
                                                className='btn btn-tertiary btn-sm'
                                                disabled={busyAction !== null}
                                                onClick={() => setConfirmAction('recreate')}
                                                data-testid='agent-env-recreate-btn'
                                            >
                                                <RefreshIcon size={15}/>
                                                <FormattedMessage
                                                    id='agent_harness.modal.recreate'
                                                    defaultMessage='Recreate'
                                                />
                                            </button>
                                            <button
                                                type='button'
                                                className='btn btn-danger btn-sm'
                                                disabled={busyAction !== null}
                                                onClick={() => setConfirmAction('delete')}
                                                data-testid='agent-env-delete-btn'
                                            >
                                                <TrashCanOutlineIcon size={15}/>
                                                <FormattedMessage
                                                    id='agent_harness.modal.delete'
                                                    defaultMessage='Delete'
                                                />
                                            </button>
                                        </div>

                                        {confirmAction && (
                                            <div
                                                className='AgentEnvironmentModal__confirmBox'
                                                data-testid='agent-env-confirm-box'
                                            >
                                                <p>
                                                    {confirmAction === 'recreate' ? (
                                                        <FormattedMessage
                                                            id='agent_harness.modal.confirm_recreate'
                                                            defaultMessage='Recreating will tear down your current sandbox and provision a fresh environment. Active runs will be interrupted.'
                                                        />
                                                    ) : (
                                                        <FormattedMessage
                                                            id='agent_harness.modal.confirm_delete'
                                                            defaultMessage='Deleting will permanently remove your sandbox pod and secrets. Continue?'
                                                        />
                                                    )}
                                                </p>
                                                <div className='AgentEnvironmentModal__confirmButtons'>
                                                    <button
                                                        type='button'
                                                        className='btn btn-danger btn-xs'
                                                        disabled={busyAction !== null}
                                                        onClick={confirmAction === 'recreate' ? handleRecreate : handleDelete}
                                                        data-testid='agent-env-confirm-yes'
                                                    >
                                                        <FormattedMessage
                                                            id='agent_harness.modal.confirm_yes'
                                                            defaultMessage='Confirm'
                                                        />
                                                    </button>
                                                    <button
                                                        type='button'
                                                        className='btn btn-tertiary btn-xs'
                                                        onClick={() => setConfirmAction(null)}
                                                    >
                                                        <FormattedMessage
                                                            id='agent_harness.modal.confirm_cancel'
                                                            defaultMessage='Cancel'
                                                        />
                                                    </button>
                                                </div>
                                            </div>
                                        )}
                                    </>
                                ) : (
                                    <div className='AgentEnvironmentModal__empty'>
                                        <p>
                                            <FormattedMessage
                                                id='agent_harness.modal.no_environment'
                                                defaultMessage='No active agent environment. Click below to provision one.'
                                            />
                                        </p>
                                        <button
                                            type='button'
                                            className='btn btn-primary btn-sm'
                                            disabled={busyAction !== null}
                                            onClick={() => {
                                                loadAll();
                                            }}
                                        >
                                            <FormattedMessage
                                                id='agent_harness.modal.provision'
                                                defaultMessage='Provision environment'
                                            />
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}

                        {activeTab === 'secrets' && (
                            <div className='AgentEnvironmentModal__section'>
                                {secretsSupported ? (
                                    <>
                                        <p className='AgentEnvironmentModal__hint'>
                                            <FormattedMessage
                                                id='agent_harness.secrets.hint'
                                                defaultMessage='Secrets are write-only and injected into your isolated sandbox. Secret values are never displayed after saving.'
                                            />
                                        </p>

                                        <form
                                            className='AgentEnvironmentModal__secretForm'
                                            onSubmit={handleSaveSecret}
                                        >
                                            <input
                                                type='text'
                                                className='form-control'
                                                value={newSecretKey}
                                                onChange={(e) => setNewSecretKey(e.target.value)}
                                                placeholder='OPENAI_API_KEY'
                                                aria-label={formatMessage({id: 'agent_harness.secrets.key_label', defaultMessage: 'Secret key name'})}
                                                data-testid='agent-secret-key-input'
                                            />
                                            <input
                                                type='password'
                                                className='form-control'
                                                value={newSecretValue}
                                                onChange={(e) => setNewSecretValue(e.target.value)}
                                                placeholder={formatMessage({id: 'agent_harness.secrets.value_placeholder', defaultMessage: 'Secret value'})}
                                                aria-label={formatMessage({id: 'agent_harness.secrets.value_label', defaultMessage: 'Secret value'})}
                                                autoComplete='new-password'
                                                data-testid='agent-secret-value-input'
                                            />
                                            <button
                                                type='submit'
                                                className='btn btn-primary btn-sm'
                                                disabled={busyAction !== null}
                                                data-testid='agent-secret-save-btn'
                                            >
                                                <FormattedMessage
                                                    id='agent_harness.secrets.save'
                                                    defaultMessage='Save'
                                                />
                                            </button>
                                        </form>

                                        <div className='AgentEnvironmentModal__secretList'>
                                            {secretKeys.length === 0 ? (
                                                <div className='AgentEnvironmentModal__empty'>
                                                    <FormattedMessage
                                                        id='agent_harness.secrets.empty'
                                                        defaultMessage='No user secrets configured yet.'
                                                    />
                                                </div>
                                            ) : (
                                                secretKeys.map((key) => (
                                                    <div
                                                        key={key}
                                                        className='AgentEnvironmentModal__secretRow'
                                                        data-testid={`agent-secret-row-${key}`}
                                                    >
                                                        <code className='AgentEnvironmentModal__secretKey'>{key}</code>
                                                        <button
                                                            type='button'
                                                            className='btn btn-danger btn-xs'
                                                            disabled={busyAction !== null}
                                                            onClick={() => handleDeleteSecret(key)}
                                                            data-testid={`agent-secret-delete-${key}`}
                                                        >
                                                            <TrashCanOutlineIcon size={13}/>
                                                            <FormattedMessage
                                                                id='agent_harness.secrets.delete'
                                                                defaultMessage='Remove'
                                                            />
                                                        </button>
                                                    </div>
                                                ))
                                            )}
                                        </div>
                                    </>
                                ) : (
                                    <div
                                        className='AgentEnvironmentModal__alert AgentEnvironmentModal__alert--info'
                                        data-testid='agent-secrets-unsupported'
                                    >
                                        <FormattedMessage
                                            id='agent_harness.secrets.unsupported'
                                            defaultMessage='Secret management is managed externally for your runner provisioner.'
                                        />
                                    </div>
                                )}
                            </div>
                        )}

                        {activeTab === 'providers' && (
                            <div className='AgentEnvironmentModal__section'>
                                <div className='AgentEnvironmentModal__sectionHeader'>
                                    <h4>
                                        <FormattedMessage
                                            id='agent_harness.providers.heading'
                                            defaultMessage='Probed Harness Providers'
                                        />
                                    </h4>
                                    <button
                                        type='button'
                                        className='btn btn-tertiary btn-xs'
                                        disabled={busyAction !== null}
                                        onClick={handleProbeProviders}
                                        data-testid='agent-providers-probe-btn'
                                    >
                                        <RefreshIcon size={14}/>
                                        <FormattedMessage
                                            id='agent_harness.providers.reprobe'
                                            defaultMessage='Re-probe'
                                        />
                                    </button>
                                </div>

                                {providers.length === 0 ? (
                                    <div className='AgentEnvironmentModal__empty'>
                                        <FormattedMessage
                                            id='agent_harness.providers.empty'
                                            defaultMessage='No providers reported yet. Wake your environment and re-probe.'
                                        />
                                    </div>
                                ) : (
                                    <div className='AgentEnvironmentModal__providerList'>
                                        {providers.map((prov) => (
                                            <div
                                                key={`${prov.driver_kind}-${prov.instance_key}`}
                                                className='AgentEnvironmentModal__providerCard'
                                                data-testid={`agent-provider-${prov.driver_kind}`}
                                            >
                                                <div className='AgentEnvironmentModal__providerHeader'>
                                                    <strong>{prov.display_name || prov.driver_kind}</strong>
                                                    <div className='AgentEnvironmentModal__providerBadges'>
                                                        {prov.version && <span className='AgentEnvironmentModal__chip'>{prov.version}</span>}
                                                        <span className={`AgentEnvironmentModal__statusBadge AgentEnvironmentModal__statusBadge--${prov.status}`}>
                                                            {prov.status}
                                                        </span>
                                                        <span className='AgentEnvironmentModal__chip'>{prov.auth_status}</span>
                                                    </div>
                                                </div>
                                                {prov.models && prov.models.length > 0 && (
                                                    <div className='AgentEnvironmentModal__modelList'>
                                                        {prov.models.map((m) => (
                                                            <span
                                                                key={m.id}
                                                                className='AgentEnvironmentModal__chip'
                                                            >
                                                                {m.display_name || m.id}
                                                            </span>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {agents.length > 0 && (
                                    <div className='AgentEnvironmentModal__subSection'>
                                        <h4>
                                            <FormattedMessage
                                                id='agent_harness.agents.heading'
                                                defaultMessage='Available AI Bots'
                                            />
                                        </h4>
                                        <div className='AgentEnvironmentModal__modelList'>
                                            {agents.map((bot) => (
                                                <span
                                                    key={bot.id}
                                                    className='AgentEnvironmentModal__chip'
                                                >
                                                    {bot.displayName || bot.username}
                                                </span>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {threads.length > 0 && (
                                    <div className='AgentEnvironmentModal__subSection'>
                                        <h4>
                                            <FormattedMessage
                                                id='agent_harness.providers.thread_config'
                                                defaultMessage='Active Thread Harness & Model'
                                            />
                                        </h4>
                                        <div className='AgentEnvironmentModal__threadForm'>
                                            <select
                                                className='form-control'
                                                value={selectedThreadId}
                                                onChange={(e) => handleThreadSelectChange(e.target.value)}
                                                aria-label={formatMessage({id: 'agent_harness.providers.select_thread', defaultMessage: 'Select thread'})}
                                            >
                                                {threads.map((th) => (
                                                    <option
                                                        key={th.id}
                                                        value={th.id}
                                                    >
                                                        {th.title || th.id}
                                                    </option>
                                                ))}
                                            </select>

                                            <select
                                                className='form-control'
                                                value={selectedDriver}
                                                onChange={(e) => {
                                                    const nextDriver = e.target.value as AgentDriverKind;
                                                    setSelectedDriver(nextDriver);
                                                    const prov = providers.find((p) => p.driver_kind === nextDriver);
                                                    const defModel = prov?.models?.find((m) => m.is_default)?.id ?? prov?.models?.[0]?.id ?? '';
                                                    setSelectedModel(defModel);
                                                }}
                                                aria-label={formatMessage({id: 'agent_harness.providers.select_driver', defaultMessage: 'Select provider'})}
                                                data-testid='agent-thread-driver-select'
                                            >
                                                {(['codex', 'claude', 'opencode'] as AgentDriverKind[]).map((kind) => (
                                                    <option
                                                        key={kind}
                                                        value={kind}
                                                    >
                                                        {kind}
                                                    </option>
                                                ))}
                                            </select>

                                            <select
                                                className='form-control'
                                                value={selectedModel}
                                                onChange={(e) => setSelectedModel(e.target.value)}
                                                aria-label={formatMessage({id: 'agent_harness.providers.select_model', defaultMessage: 'Select model'})}
                                                data-testid='agent-thread-model-select'
                                            >
                                                <option value=''>
                                                    {formatMessage({id: 'agent_harness.providers.default_model', defaultMessage: 'Default model'})}
                                                </option>
                                                {(activeProvider?.models ?? []).map((m) => (
                                                    <option
                                                        key={m.id}
                                                        value={m.id}
                                                    >
                                                        {m.display_name || m.id}
                                                    </option>
                                                ))}
                                            </select>

                                            <select
                                                className='form-control'
                                                value={selectedRuntimeMode}
                                                onChange={(e) => setSelectedRuntimeMode(e.target.value as AgentRuntimeMode)}
                                                aria-label={formatMessage({id: 'agent_harness.providers.select_runtime_mode', defaultMessage: 'Select runtime mode'})}
                                            >
                                                {RUNTIME_MODES.map((mode) => (
                                                    <option
                                                        key={mode}
                                                        value={mode}
                                                    >
                                                        {mode}
                                                    </option>
                                                ))}
                                            </select>

                                            <button
                                                type='button'
                                                className='btn btn-primary btn-sm'
                                                disabled={busyAction !== null}
                                                onClick={handleApplyThreadConfig}
                                                data-testid='agent-thread-apply-btn'
                                            >
                                                <FormattedMessage
                                                    id='agent_harness.providers.apply'
                                                    defaultMessage='Apply'
                                                />
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </GenericModal>
    );
};

export default AgentEnvironmentModal;
