// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useContext, useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    CloseIcon,
    ConsoleIcon,
    CreationOutlineIcon,
    FileTextOutlineIcon,
    GlobeIcon,
    MagnifyIcon,
    PencilOutlineIcon,
    SendIcon,
    ToolsIcon,
} from '@mattermost/compass-icons/components';
import type {
    AgentAnnotation,
    AgentRunStatus,
    AgentRuntimeRequest,
    AgentToolCall,
    AgentTurnItem,
} from '@mattermost/types/agent_harness';
import type {Post} from '@mattermost/types/posts';

import {
    cancelAgentTurn,
    fetchHarnessRunDetail,
    respondHarnessRuntimeRequest,
    steerAgentThread,
} from 'actions/agent_harness';
import {
    getAgentPostStream,
    getAgentProviders,
    getAgentRunDetail,
    getAgentThreadById,
    makeGetRuntimeRequestsForRun,
} from 'selectors/views/agent_harness';

import {AgentThreadSurfaceContext} from 'components/agent_harness/agent_thread_surface_context';
import AgentProviderIcon from 'components/agent_harness/provider_icon';
import {
    buildWorkLogEntries,
    extractQuestionsFromRequest,
    getRuntimeRequestMeta,
    type WorkLogDisplayCategory,
} from 'components/agent_harness/runtime_request_utils';
import ExternalLink from 'components/external_link';
import PostMarkdown from 'components/post_markdown';

import type {TextFormattingOptions} from 'utils/text_formatting';

import type {DispatchFunc, GlobalState} from 'types/store';

import './agent_post.scss';

const ACTIVE_RUN_STATUSES = new Set<string>([
    'queued',
    'provisioning_environment',
    'running',
    'waiting_approval',
    'waiting_input',
]);

export type Props = {
    post: Post;
    isRHS?: boolean;
    compactDisplay?: boolean;
    options?: TextFormattingOptions;
    imageProps?: Record<string, unknown>;
    showPostEditedIndicator?: boolean;
    disableInteractions?: boolean;
    onClick?: (e: React.MouseEvent<HTMLDivElement, MouseEvent>) => void;
};

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function parseJsonArrayProp<T>(raw: unknown): T[] {
    if (Array.isArray(raw)) {
        return raw as T[];
    }
    if (typeof raw !== 'string' || !raw.trim()) {
        return [];
    }
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
        return [];
    }
}

function isSafeHttpUrl(rawUrl: string | undefined): boolean {
    if (!rawUrl) {
        return false;
    }
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

const WorkLogCategoryIcon: React.FC<{category: WorkLogDisplayCategory}> = ({category}) => {
    switch (category) {
    case 'read':
        return <FileTextOutlineIcon size={13}/>;
    case 'edit':
        return <PencilOutlineIcon size={13}/>;
    case 'command':
        return <ConsoleIcon size={13}/>;
    case 'search':
        return <MagnifyIcon size={13}/>;
    case 'web':
        return <GlobeIcon size={13}/>;
    case 'tool':
    default:
        return <ToolsIcon size={13}/>;
    }
};

type RuntimeRequestCardProps = {
    request: AgentRuntimeRequest;
    disabled?: boolean;
    onRespond: (
        requestId: string,
        status: 'approved' | 'rejected' | 'answered',
        response?: Record<string, unknown>,
    ) => Promise<string | null>;
};

const RuntimeRequestCard: React.FC<RuntimeRequestCardProps> = ({
    request,
    disabled,
    onRespond,
}) => {
    const {formatMessage} = useIntl();
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string[]>>({});
    const [customByQuestion, setCustomByQuestion] = useState<Record<string, string>>({});
    const [freeformInput, setFreeformInput] = useState('');

    const isPending = request.status === 'pending';
    const questions = useMemo(() => extractQuestionsFromRequest(request), [request]);

    const handleAction = async (
        status: 'approved' | 'rejected' | 'answered',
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
            const nextSelected = current[0] === label ? [] : [label];
            if (nextSelected.length > 0) {
                setCustomByQuestion((prevCustom) => ({...prevCustom, [qId]: ''}));
            }
            return {
                ...prev,
                [qId]: nextSelected,
            };
        });
    };

    const handleUserInputSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (questions.length > 0) {
            const answers: Record<string, {answers: string[]}> = {};
            for (const q of questions) {
                const selected = selectedByQuestion[q.id] ?? [];
                const custom = q.allowFreeForm ? (customByQuestion[q.id] ?? '').trim() : '';
                const combined: string[] = [];
                for (const item of selected) {
                    if (item.trim()) {
                        combined.push(item.trim());
                    }
                }
                if (custom && (q.multiSelect || combined.length === 0)) {
                    combined.push(custom);
                }
                answers[q.id] = {answers: combined};
            }
            handleAction('answered', {answers});
            return;
        }
        handleAction('answered', {answer: freeformInput.trim()});
    };

    const defaultRequestTitle = request.kind === 'user_input' ?
        formatMessage({id: 'agent_harness.request.user_input', defaultMessage: 'Question from agent'}) :
        formatMessage({id: 'agent_harness.request.approval', defaultMessage: 'Approval required'});

    const meta = getRuntimeRequestMeta(request, defaultRequestTitle);

    if (!isPending) {
        return (
            <div
                className={`AgentPost__resolvedRow AgentPost__resolvedRow--${request.status}`}
                data-testid={`agent-runtime-request-${request.id}`}
            >
                {request.status === 'rejected' || request.status === 'cancelled' ? (
                    <CloseIcon size={13}/>
                ) : (
                    <CheckIcon size={13}/>
                )}
                <span className='AgentPost__resolvedTitle'>{meta.title}</span>
                <span className='AgentPost__resolvedStatus'>{request.status}</span>
            </div>
        );
    }

    return (
        <div
            className={`AgentPost__request AgentPost__request--${request.status}`}
            data-testid={`agent-runtime-request-${request.id}`}
        >
            <div className='AgentPost__requestHeader'>
                <span className='AgentPost__requestTitle'>{meta.title}</span>
                <span className={`AgentPost__statusPill AgentPost__statusPill--${request.status}`}>
                    {request.status}
                </span>
            </div>

            {meta.reason && <p className='AgentPost__requestReason'>{meta.reason}</p>}

            {meta.command && (
                <pre className='AgentPost__codeBlock'>
                    <code>{meta.command}</code>
                </pre>
            )}

            {meta.details.length > 0 && (
                <ul className='AgentPost__requestDetails'>
                    {meta.details.map((line) => (
                        <li key={line}>{line}</li>
                    ))}
                </ul>
            )}

            {!disabled && request.kind !== 'user_input' && (
                <div className='AgentPost__requestActions'>
                    <button
                        type='button'
                        className='btn btn-primary btn-xs'
                        disabled={submitting}
                        onClick={() => handleAction('approved', {decision: 'accept'})}
                        data-testid={`agent-request-approve-${request.id}`}
                    >
                        <CheckIcon size={14}/>
                        <FormattedMessage
                            id='agent_harness.request.approve'
                            defaultMessage='Approve'
                        />
                    </button>
                    <button
                        type='button'
                        className='btn btn-danger btn-xs'
                        disabled={submitting}
                        onClick={() => handleAction('rejected', {decision: 'decline'})}
                        data-testid={`agent-request-deny-${request.id}`}
                    >
                        <CloseIcon size={14}/>
                        <FormattedMessage
                            id='agent_harness.request.deny'
                            defaultMessage='Deny'
                        />
                    </button>
                </div>
            )}

            {!disabled && request.kind === 'user_input' && (
                <form
                    className='AgentPost__inputForm'
                    onSubmit={handleUserInputSubmit}
                >
                    {questions.length > 0 ? (
                        questions.map((q) => {
                            const selected = selectedByQuestion[q.id] ?? [];
                            return (
                                <div
                                    key={q.id}
                                    className='AgentPost__question'
                                >
                                    {q.header && <div className='AgentPost__questionHeader'>{q.header}</div>}
                                    <div className='AgentPost__questionText'>{q.question}</div>
                                    {q.options.length > 0 && (
                                        <div className='AgentPost__questionOptions'>
                                            {q.options.map((opt) => {
                                                const active = selected.includes(opt.label);
                                                return (
                                                    <button
                                                        key={opt.label}
                                                        type='button'
                                                        className={`AgentPost__optionChip ${active ? 'AgentPost__optionChip--selected' : ''}`}
                                                        aria-pressed={active}
                                                        onClick={() => toggleOption(q.id, opt.label, q.multiSelect)}
                                                    >
                                                        <span>{opt.label}</span>
                                                        {opt.description && (
                                                            <span className='AgentPost__optionDesc'>{opt.description}</span>
                                                        )}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    )}
                                    {q.allowFreeForm && (
                                        <input
                                            type='text'
                                            className='form-control AgentPost__questionInput'
                                            value={customByQuestion[q.id] ?? ''}
                                            onChange={(e) => {
                                                const nextVal = e.target.value;
                                                setCustomByQuestion((prev) => ({...prev, [q.id]: nextVal}));
                                                if (!q.multiSelect && nextVal.trim().length > 0) {
                                                    setSelectedByQuestion((prev) => ({...prev, [q.id]: []}));
                                                }
                                            }}
                                            placeholder={formatMessage({
                                                id: 'agent_harness.request.custom_answer_placeholder',
                                                defaultMessage: 'Or enter a custom response...',
                                            })}
                                        />
                                    )}
                                </div>
                            );
                        })
                    ) : (
                        <input
                            type='text'
                            className='form-control AgentPost__questionInput'
                            value={freeformInput}
                            onChange={(e) => setFreeformInput(e.target.value)}
                            placeholder={formatMessage({
                                id: 'agent_harness.request.input_placeholder',
                                defaultMessage: 'Enter your response...',
                            })}
                        />
                    )}
                    <div className='AgentPost__requestActions'>
                        <button
                            type='submit'
                            className='btn btn-primary btn-xs'
                            disabled={submitting}
                            data-testid={`agent-request-submit-${request.id}`}
                        >
                            <FormattedMessage
                                id='agent_harness.request.submit'
                                defaultMessage='Submit'
                            />
                        </button>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-xs'
                            disabled={submitting}
                            onClick={() => handleAction('rejected', {decision: 'decline'})}
                            data-testid={`agent-request-cancel-${request.id}`}
                        >
                            <FormattedMessage
                                id='agent_harness.request.dismiss'
                                defaultMessage='Cancel'
                            />
                        </button>
                    </div>
                </form>
            )}

            {errorText && (
                <div
                    className='AgentPost__errorText'
                    role='alert'
                >
                    {errorText}
                </div>
            )}
        </div>
    );
};

const AgentPost: React.FC<Props> = ({
    post,
    isRHS,
    options,
    imageProps,
    showPostEditedIndicator,
    disableInteractions,
    onClick,
}) => {
    const dispatch = useDispatch<DispatchFunc>();
    const {formatMessage} = useIntl();

    const postProps = (post.props ?? {}) as Record<string, unknown>;
    const runId = asString(postProps.harness_run_id);
    const threadId = asString(postProps.harness_thread_id) || asString(postProps.conversation_id);
    const driverName = asString(postProps.harness_driver);
    const modelName = asString(postProps.harness_model);
    const persistedStatus = asString(postProps.harness_status) as AgentRunStatus | '';

    const getRequestsForRun = useMemo(() => makeGetRuntimeRequestsForRun(), []);
    const {hideExecutionControls, dockPendingRequests, minimalPostChrome} = useContext(AgentThreadSurfaceContext);
    const stream = useSelector((state: GlobalState) => getAgentPostStream(state, post.id));
    const runDetail = useSelector((state: GlobalState) => getAgentRunDetail(state, runId));
    const liveRequests = useSelector((state: GlobalState) => getRequestsForRun(state, runId));
    const providers = useSelector(getAgentProviders);
    const thread = useSelector((state: GlobalState) => getAgentThreadById(state, threadId));

    const [reasoningOpen, setReasoningOpen] = useState(false);
    const [stepsOpen, setStepsOpen] = useState(false);
    const [cancelling, setCancelling] = useState(false);
    const [steerOpen, setSteerOpen] = useState(false);
    const [steerInput, setSteerInput] = useState('');
    const [steering, setSteering] = useState(false);
    const [steerError, setSteerError] = useState<string | null>(null);
    const [steerFeedback, setSteerFeedback] = useState<string | null>(null);

    useEffect(() => {
        if (!runId || disableInteractions) {
            return;
        }
        if (!runDetail) {
            dispatch(fetchHarnessRunDetail(runId));
        }
    }, [dispatch, runId, runDetail, disableInteractions]);

    useEffect(() => {
        if (!runId || disableInteractions) {
            return;
        }
        if (stream && !stream.isStreaming) {
            dispatch(fetchHarnessRunDetail(runId));
        }
    }, [dispatch, runId, stream?.isStreaming, disableInteractions]);

    const effectiveText = stream?.text !== undefined && (stream.isStreaming || stream.text.length > 0) ?
        stream.text :
        post.message;

    const agentErrorText = asString(postProps.agent_error) || asString(runDetail?.run?.error_message);

    const reasoningText = useMemo(() => {
        if (stream?.reasoning) {
            return stream.reasoning;
        }
        return asString(postProps.llm_reasoning) || asString(postProps.reasoning_summary);
    }, [stream?.reasoning, postProps.llm_reasoning, postProps.reasoning_summary]);

    const toolCalls = useMemo<AgentToolCall[]>(() => {
        if (stream?.toolCalls && stream.toolCalls.length > 0) {
            return stream.toolCalls;
        }
        return parseJsonArrayProp<AgentToolCall>(postProps.tool_calls);
    }, [stream?.toolCalls, postProps.tool_calls]);

    const annotations = useMemo<AgentAnnotation[]>(() => {
        if (stream?.annotations && stream.annotations.length > 0) {
            return stream.annotations;
        }
        return parseJsonArrayProp<AgentAnnotation>(postProps.annotations);
    }, [stream?.annotations, postProps.annotations]);

    const stepItems = useMemo<AgentTurnItem[]>(() => {
        if (!runDetail?.items) {
            return [];
        }
        return runDetail.items.filter((item) => item.kind !== 'text' && item.kind !== 'reasoning');
    }, [runDetail?.items]);

    // Human-readable T3 Code WorkLog entries (internal interactive tools & raw JSON hidden).
    const workLogEntries = useMemo(
        () => buildWorkLogEntries(stepItems, toolCalls),
        [stepItems, toolCalls],
    );

    const mergedRequests = useMemo<AgentRuntimeRequest[]>(() => {
        const byId = new Map<string, AgentRuntimeRequest>();
        for (const req of runDetail?.requests ?? []) {
            byId.set(req.id, req);
        }
        for (const req of liveRequests) {
            byId.set(req.id, req);
        }
        return Array.from(byId.values()).sort((a, b) => a.create_at - b.create_at);
    }, [runDetail?.requests, liveRequests]);

    // When center view docks pending requests above the composer, only show resolved requests inline.
    const visibleRequests = useMemo<AgentRuntimeRequest[]>(() => {
        if (!dockPendingRequests) {
            return mergedRequests;
        }
        return mergedRequests.filter((req) => req.status !== 'pending');
    }, [dockPendingRequests, mergedRequests]);

    const hasPendingRequest = mergedRequests.some((r) => r.status === 'pending');

    const effectiveStatus = useMemo(() => {
        if (stream?.cancelled) {
            return 'interrupted';
        }
        if (stream?.isStreaming) {
            return hasPendingRequest ? 'waiting_approval' : 'running';
        }
        if (runDetail?.run?.status) {
            return runDetail.run.status;
        }
        return persistedStatus || 'completed';
    }, [stream?.cancelled, stream?.isStreaming, hasPendingRequest, runDetail?.run?.status, persistedStatus]);

    const isActive = Boolean(stream?.isStreaming) || ACTIVE_RUN_STATUSES.has(effectiveStatus);

    const matchedProvider = useMemo(() => {
        if (providers.length === 0) {
            return undefined;
        }
        if (thread?.provider_instance_id) {
            const byId = providers.find((p) => p.id === thread.provider_instance_id);
            if (byId) {
                return byId;
            }
        }
        const effectiveDriver = thread?.driver_kind || driverName;
        if (!effectiveDriver) {
            return undefined;
        }
        return providers.find((p) => p.driver_kind === effectiveDriver);
    }, [providers, thread?.provider_instance_id, thread?.driver_kind, driverName]);

    const supportsSteer = Boolean(threadId) && (matchedProvider ? matchedProvider.capabilities.supports_steer : true);

    const handleCancel = useCallback(async () => {
        setCancelling(true);
        await dispatch(cancelAgentTurn(post.id, threadId || undefined));
        setCancelling(false);
    }, [dispatch, post.id, threadId]);

    const handleSteerSubmit = useCallback(async (e: React.FormEvent) => {
        e.preventDefault();
        const trimmed = steerInput.trim();
        if (!trimmed || !threadId) {
            return;
        }
        setSteering(true);
        setSteerError(null);
        setSteerFeedback(null);
        const res = await dispatch(steerAgentThread(threadId, trimmed));
        setSteering(false);
        if (res.error) {
            setSteerError(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.steer.error',
                    defaultMessage: 'Failed to send steer instruction.',
                }),
            );
            return;
        }
        setSteerInput('');
        setSteerFeedback(formatMessage({
            id: 'agent_harness.steer.sent',
            defaultMessage: 'Steer sent to active run.',
        }));
    }, [dispatch, formatMessage, steerInput, threadId]);

    const handleRespondRequest = useCallback(async (
        requestId: string,
        status: 'approved' | 'rejected' | 'answered',
        response?: Record<string, unknown>,
    ): Promise<string | null> => {
        const res = await dispatch(respondHarnessRuntimeRequest(requestId, status, response));
        if (res.error) {
            return (res.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.request.error',
                defaultMessage: 'Failed to send response.',
            });
        }
        return null;
    }, [dispatch, formatMessage]);

    const effectiveDriver = driverName || thread?.driver_kind || '';
    const messageId = isRHS ? `rhsPostMessageText_${post.id}` : `postMessageText_${post.id}`;

    const showStatusTag = effectiveStatus && effectiveStatus !== 'completed' && !(dockPendingRequests && hasPendingRequest);

    const workLogSummaryLabel = useMemo(() => {
        if (workLogEntries.length === 1) {
            return workLogEntries[0].label;
        }
        return formatMessage({
            id: 'agent_harness.post.worked_steps',
            defaultMessage: 'Worked · {count} steps',
        }, {count: workLogEntries.length});
    }, [workLogEntries, formatMessage]);

    return (
        <div
            className={classNames('AgentPost', {
                'AgentPost--minimal': minimalPostChrome,
            })}
            data-testid={`agent-post-${post.id}`}
        >
            <div className='AgentPost__header'>
                <div className='AgentPost__meta'>
                    {minimalPostChrome ? (
                        <>
                            {effectiveDriver && (
                                <span className='AgentPost__providerIdentity'>
                                    <AgentProviderIcon
                                        driverKind={effectiveDriver}
                                        size={13}
                                    />
                                    <span>{effectiveDriver}</span>
                                </span>
                            )}
                            {modelName && (
                                <span className='AgentPost__modelQuiet'>
                                    {effectiveDriver ? `· ${modelName}` : modelName}
                                </span>
                            )}
                            {showStatusTag && (
                                <span
                                    className={`AgentPost__statusDotLabel AgentPost__statusDotLabel--${effectiveStatus}`}
                                    role='status'
                                >
                                    {effectiveStatus.replace(/_/g, ' ')}
                                </span>
                            )}
                        </>
                    ) : (
                        <>
                            <span className='AgentPost__aiBadge'>
                                {effectiveDriver ? (
                                    <AgentProviderIcon
                                        driverKind={effectiveDriver}
                                        size={12}
                                    />
                                ) : (
                                    <CreationOutlineIcon size={13}/>
                                )}
                                <FormattedMessage
                                    id='agent_harness.post.badge'
                                    defaultMessage='AI'
                                />
                            </span>
                            {driverName && <span className='AgentPost__tag'>{driverName}</span>}
                            {modelName && <span className='AgentPost__tag'>{modelName}</span>}
                            {showStatusTag && (
                                <span
                                    className={`AgentPost__statusPill AgentPost__statusPill--${effectiveStatus}`}
                                    role='status'
                                >
                                    {effectiveStatus.replace(/_/g, ' ')}
                                </span>
                            )}
                        </>
                    )}
                </div>

                {isActive && !disableInteractions && !hideExecutionControls && (
                    <div className='AgentPost__headerActions'>
                        {supportsSteer && (
                            <button
                                type='button'
                                className='btn btn-tertiary btn-xs AgentPost__steerToggleBtn'
                                aria-expanded={steerOpen}
                                onClick={() => {
                                    setSteerOpen((v) => !v);
                                    setSteerError(null);
                                    setSteerFeedback(null);
                                }}
                                data-testid={`agent-post-steer-toggle-${post.id}`}
                            >
                                <SendIcon size={13}/>
                                <FormattedMessage
                                    id='agent_harness.post.steer'
                                    defaultMessage='Steer'
                                />
                            </button>
                        )}
                        <button
                            type='button'
                            className='btn btn-danger btn-xs AgentPost__stopBtn'
                            disabled={cancelling}
                            onClick={handleCancel}
                            data-testid={`agent-post-stop-${post.id}`}
                        >
                            <FormattedMessage
                                id='agent_harness.post.stop'
                                defaultMessage='Stop'
                            />
                        </button>
                    </div>
                )}
            </div>

            {isActive && !disableInteractions && !hideExecutionControls && supportsSteer && steerOpen && (
                <form
                    className='AgentPost__steerForm'
                    onSubmit={handleSteerSubmit}
                    data-testid={`agent-post-steer-form-${post.id}`}
                >
                    <input
                        type='text'
                        className='form-control AgentPost__steerInput'
                        value={steerInput}
                        onChange={(e) => setSteerInput(e.target.value)}
                        placeholder={formatMessage({
                            id: 'agent_harness.steer.placeholder',
                            defaultMessage: 'Steer the running agent mid-turn...',
                        })}
                        aria-label={formatMessage({
                            id: 'agent_harness.steer.input_label',
                            defaultMessage: 'Mid-turn steer instruction',
                        })}
                        disabled={steering}
                        data-testid={`agent-post-steer-input-${post.id}`}
                    />
                    <button
                        type='submit'
                        className='btn btn-primary btn-xs AgentPost__steerSubmitBtn'
                        disabled={steering || !steerInput.trim()}
                        data-testid={`agent-post-steer-submit-${post.id}`}
                    >
                        <FormattedMessage
                            id='agent_harness.steer.send'
                            defaultMessage='Steer'
                        />
                    </button>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-xs'
                        onClick={() => setSteerOpen(false)}
                        disabled={steering}
                        data-testid={`agent-post-steer-cancel-${post.id}`}
                    >
                        <CloseIcon size={13}/>
                    </button>
                </form>
            )}

            {isActive && steerError && (
                <div
                    className='AgentPost__errorText'
                    role='alert'
                    data-testid={`agent-post-steer-error-${post.id}`}
                >
                    {steerError}
                </div>
            )}

            {isActive && steerFeedback && (
                <div
                    className='AgentPost__steerFeedback'
                    role='status'
                    data-testid={`agent-post-steer-feedback-${post.id}`}
                >
                    {steerFeedback}
                </div>
            )}

            {effectiveStatus === 'failed' && agentErrorText && effectiveText.trim() !== agentErrorText.trim() && (
                <div
                    className='AgentPost__errorText'
                    role='alert'
                    data-testid={`agent-post-run-error-${post.id}`}
                >
                    {agentErrorText}
                </div>
            )}

            {reasoningText && (
                <div className='AgentPost__workLog'>
                    <button
                        type='button'
                        className='AgentPost__workLogToggle'
                        aria-expanded={reasoningOpen}
                        onClick={() => setReasoningOpen((v) => !v)}
                        data-testid={`agent-post-reasoning-toggle-${post.id}`}
                    >
                        {reasoningOpen ? <ChevronDownIcon size={14}/> : <ChevronRightIcon size={14}/>}
                        <span>
                            {stream?.isStreaming && !stream.isReasoningDone ? (
                                <FormattedMessage
                                    id='agent_harness.post.thinking'
                                    defaultMessage='Thinking...'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.post.reasoning'
                                    defaultMessage='Thought process'
                                />
                            )}
                        </span>
                    </button>
                    {reasoningOpen && (
                        <div
                            className='AgentPost__reasoningBody'
                            data-testid={`agent-post-reasoning-body-${post.id}`}
                        >
                            {reasoningText}
                        </div>
                    )}
                </div>
            )}

            {workLogEntries.length > 0 && (
                <div className='AgentPost__workLog'>
                    <button
                        type='button'
                        className='AgentPost__workLogToggle'
                        aria-expanded={stepsOpen}
                        onClick={() => setStepsOpen((v) => !v)}
                        data-testid={`agent-post-steps-toggle-${post.id}`}
                    >
                        {stepsOpen ? <ChevronDownIcon size={14}/> : <ChevronRightIcon size={14}/>}
                        <WorkLogCategoryIcon category={workLogEntries[workLogEntries.length - 1].category}/>
                        <span className='AgentPost__workLogLabel'>{workLogSummaryLabel}</span>
                    </button>
                    {stepsOpen && (
                        <ul
                            className='AgentPost__workLogList'
                            data-testid={`agent-post-steps-list-${post.id}`}
                        >
                            {workLogEntries.map((entry) => (
                                <li
                                    key={entry.id}
                                    className={classNames('AgentPost__workLogRow', {
                                        'AgentPost__workLogRow--error': entry.status === 'failed' || entry.status === 'rejected' || entry.status === 'declined',
                                    })}
                                >
                                    <span className='AgentPost__workLogRowIcon'>
                                        <WorkLogCategoryIcon category={entry.category}/>
                                    </span>
                                    <span className='AgentPost__workLogRowText'>
                                        <span className='AgentPost__workLogRowLabel'>{entry.label}</span>
                                        {entry.errorDetail && (
                                            <span className='AgentPost__workLogRowError'>{entry.errorDetail}</span>
                                        )}
                                    </span>
                                    {(entry.status === 'running' || entry.status === 'failed' || entry.status === 'rejected') && (
                                        <span className={`AgentPost__workLogRowStatus AgentPost__workLogRowStatus--${entry.status}`}>
                                            {entry.status}
                                        </span>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            {visibleRequests.length > 0 && (
                <div className='AgentPost__requests'>
                    {visibleRequests.map((req) => (
                        <RuntimeRequestCard
                            key={req.id}
                            request={req}
                            disabled={disableInteractions}
                            onRespond={handleRespondRequest}
                        />
                    ))}
                </div>
            )}

            <div
                id={messageId}
                className='post-message__text AgentPost__markdown'
                data-testid='post-message-text'
                dir='auto'
                onClick={onClick}
            >
                {effectiveText ? (
                    <PostMarkdown
                        message={effectiveText}
                        imageProps={imageProps}
                        options={options}
                        post={post}
                        channelId={post.channel_id}
                        showPostEditedIndicator={minimalPostChrome ? false : showPostEditedIndicator}
                        isRHS={isRHS}
                        disableInteractions={disableInteractions}
                    />
                ) : (
                    isActive && !hasPendingRequest && (
                        <span className='AgentPost__placeholder'>
                            <FormattedMessage
                                id='agent_harness.post.working'
                                defaultMessage='Working...'
                            />
                        </span>
                    )
                )}
                {stream?.isStreaming && !hasPendingRequest && (
                    <span
                        className='AgentPost__cursor'
                        aria-hidden='true'
                    />
                )}
            </div>

            {annotations.length > 0 && (
                <div className='AgentPost__annotations'>
                    {annotations.filter((ann) => isSafeHttpUrl(ann.url)).map((ann, idx) => (
                        <ExternalLink
                            key={`${ann.url}-${idx}`}
                            href={ann.url!}
                            location='agent_post'
                            className='AgentPost__citation'
                        >
                            {ann.index === undefined ? '' : `[${ann.index}] `}
                            {ann.title || ann.url}
                        </ExternalLink>
                    ))}
                </div>
            )}
        </div>
    );
};

export default AgentPost;
