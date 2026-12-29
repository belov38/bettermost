// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useContext, useEffect, useMemo, useState} from 'react';
import type {IntlShape} from 'react-intl';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {
    AlertCircleOutlineIcon,
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ClockOutlineIcon,
    CloseIcon,
    ConsoleIcon,
    CreationOutlineIcon,
    FileTextOutlineIcon,
    GlobeIcon,
    KeyVariantIcon,
    MagnifyIcon,
    PencilOutlineIcon,
    RefreshIcon,
    SendIcon,
    ServerOutlineIcon,
    ShieldCheckOutlineIcon,
    ToolsIcon,
} from '@mattermost/compass-icons/components';
import {Button} from '@mattermost/compass-ui/components/button';
import type {
    AgentAnnotation,
    AgentRunStatus,
    AgentRuntimeRequest,
    AgentToolCall,
    AgentTurnItem,
} from '@mattermost/types/agent_harness';
import type {Post} from '@mattermost/types/posts';

import {Client4} from 'mattermost-redux/client';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {
    cancelAgentTurn,
    fetchHarnessRunDetail,
    fetchHarnessThreadDetail,
    openAgentSettings,
    respondHarnessRuntimeRequest,
    steerAgentThread,
} from 'actions/agent_harness';
import {
    getAgentEnvironment,
    getAgentPostStream,
    getAgentProviders,
    getAgentRunDetail,
    getAgentThreadActiveRun,
    getAgentThreadById,
    getAgentThreadDetail,
    makeGetRuntimeRequestsForRun,
} from 'selectors/views/agent_harness';

import {getActionLabel, getStatusLabel, getStepLabel} from 'components/agent_harness/action_labels';
import {AgentChatActionsContext, AgentThreadSurfaceContext} from 'components/agent_harness/agent_thread_surface_context';
import {AllowInChatButton, ApprovalContext} from 'components/agent_harness/approval_actions';
import {
    buildHumanApprovalSummary,
    extractTechnicalArgumentsPreview,
    supportsThreadApproval,
} from 'components/agent_harness/composer/agent_pending_request_drawer';
import {
    HTMLRenderCard,
    extractHTMLArtifactsFromText,
    extractHTMLArtifactsFromToolCalls,
    mergeHTMLArtifacts,
} from 'components/agent_harness/deliverables/html_render_card';
import {isEnvironmentAutoWakeable} from 'components/agent_harness/provider_eligibility';
import AgentProviderIcon from 'components/agent_harness/provider_icon';
import {
    buildWorkLogEntries,
    extractQuestionsFromRequest,
    getRuntimeRequestMeta,
    getToolIdentity,
    type WorkLogDisplayCategory,
} from 'components/agent_harness/runtime_request_utils';
import ExternalLink from 'components/external_link';
import PostMarkdown from 'components/post_markdown';

import type {TextFormattingOptions} from 'utils/text_formatting';

import type {GlobalState} from 'types/store';

import HighlightCite from './highlight_cite';
import {summarizeWorkLog} from './work_log_summary';

import './agent_post.scss';

const ACTIVE_RUN_STATUSES = new Set<string>([
    'queued',
    'provisioning_environment',
    'running',
    'waiting_approval',
    'waiting_input',
]);

// Waking a suspended managed workspace normally takes ~2s, which is
// indistinguishable from the agent starting up. Only mention the wake when it
// takes noticeably longer than that.
export const WAKING_STATUS_DELAY_MS = 3000;

function useDelayedFlag(active: boolean, delayMs: number): boolean {
    const [elapsed, setElapsed] = useState(false);
    useEffect(() => {
        if (!active) {
            setElapsed(false);
            return undefined;
        }
        const timer = setTimeout(() => setElapsed(true), delayMs);
        return () => clearTimeout(timer);
    }, [active, delayMs]);
    return active && elapsed;
}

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

type StructuredErrorCode =
    'quota_exceeded' |
    'auth_expired' |
    'runner_offline' |
    'timeout' |
    'rate_limited' |
    'empty_response' |
    'provider_error';

type StructuredErrorRecoveryAction =
    'reconnect_provider' |
    'retry' |
    'wait_quota' |
    'contact_admin';

type StructuredErrorInfo = {
    code: StructuredErrorCode;
    retry_after_at?: number;
    recovery_action: StructuredErrorRecoveryAction;
};

const VALID_ERROR_CODES = new Set<StructuredErrorCode>([
    'quota_exceeded',
    'auth_expired',
    'runner_offline',
    'timeout',
    'rate_limited',
    'empty_response',
    'provider_error',
]);

const VALID_RECOVERY_ACTIONS = new Set<StructuredErrorRecoveryAction>([
    'reconnect_provider',
    'retry',
    'wait_quota',
    'contact_admin',
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return undefined;
}

function parseStructuredErrorProp(raw: unknown): StructuredErrorInfo | null {
    let parsed: Record<string, unknown> | undefined;
    if (typeof raw === 'string' && raw.trim()) {
        try {
            parsed = asRecord(JSON.parse(raw));
        } catch {
            return null;
        }
    } else {
        parsed = asRecord(raw);
    }
    if (!parsed) {
        return null;
    }
    const code = asString(parsed.code) as StructuredErrorCode;
    const title = asString(parsed.title).trim();
    const description = asString(parsed.description).trim();
    const recoveryAction = asString(parsed.recovery_action) as StructuredErrorRecoveryAction;
    if (!VALID_ERROR_CODES.has(code) || !title || !description || !VALID_RECOVERY_ACTIONS.has(recoveryAction)) {
        return null;
    }
    const retryAfterRaw = parsed.retry_after_at;
    const retryAfterAt = typeof retryAfterRaw === 'number' && Number.isFinite(retryAfterRaw) && retryAfterRaw > 0 ?
        retryAfterRaw :
        undefined;
    return {
        code,
        retry_after_at: retryAfterAt,
        recovery_action: recoveryAction,
    };
}

function classifyClientError(errorCode: string, errorMessage: string): StructuredErrorInfo {
    const combined = `${errorCode} ${errorMessage}`.toLowerCase();
    const hasAny = (needles: string[]) => needles.some((n) => combined.includes(n));

    if (hasAny(['quota_exceeded', 'insufficient_quota', 'quota', 'usage limit', 'out of credits', 'billing limit', 'spending limit', 'plan limit'])) {
        return {
            code: 'quota_exceeded',
            recovery_action: 'wait_quota',
        };
    }
    if (hasAny(['auth_expired', 'auth_error', 'unauthenticated', 'unauthorized', 'invalid_api_key', 'invalid api key', 'token expired', 'session expired', 'oauth', 'sign in', '401'])) {
        return {
            code: 'auth_expired',
            recovery_action: 'reconnect_provider',
        };
    }
    if (hasAny(['runner_offline', 'runner_not_connected', 'runner disconnected', 'runner offline', 'workspace unavailable', 'environment unavailable', 'environment suspended', 'not connected', 'connection lost', 'econnrefused'])) {
        return {
            code: 'runner_offline',
            recovery_action: 'contact_admin',
        };
    }
    if (hasAny(['rate_limited', 'rate_limit', 'rate limit', 'too many requests', 'overloaded', 'throttl', '429', '529'])) {
        return {
            code: 'rate_limited',
            recovery_action: 'retry',
        };
    }
    if (hasAny(['timeout', 'timed out', 'deadline exceeded', 'gateway timeout', '504', 'took too long'])) {
        return {
            code: 'timeout',
            recovery_action: 'retry',
        };
    }
    if (hasAny(['empty_response', 'empty response'])) {
        return {
            code: 'empty_response',
            recovery_action: 'retry',
        };
    }
    return {
        code: 'provider_error',
        recovery_action: 'retry',
    };
}

function getDetailedErrorCopy(code: StructuredErrorCode, formatMessage: IntlShape['formatMessage']) {
    switch (code) {
    case 'quota_exceeded':
        return {
            title: formatMessage({id: 'agent_harness.error.quota_exceeded.details_title', defaultMessage: 'Usage limit reached', description: 'Detailed agent error card heading'}),
            description: formatMessage({id: 'agent_harness.error.quota_exceeded.details_description', defaultMessage: 'Your AI provider account has reached its current usage or quota limit. Wait for the quota window to reset or check your provider plan.', description: 'Explanation and recovery steps in a detailed agent error card'}),
        };
    case 'auth_expired':
        return {
            title: formatMessage({id: 'agent_harness.error.auth_expired.details_title', defaultMessage: 'AI provider sign-in expired', description: 'Detailed agent error card heading'}),
            description: formatMessage({id: 'agent_harness.error.auth_expired.details_description', defaultMessage: 'Your connection to the AI provider needs to be refreshed. Reconnect your provider account and try again.', description: 'Explanation and recovery steps in a detailed agent error card'}),
        };
    case 'runner_offline':
        return {
            title: formatMessage({id: 'agent_harness.error.runner_offline.details_title', defaultMessage: 'Assistant workspace is offline', description: 'Detailed agent error card heading'}),
            description: formatMessage({id: 'agent_harness.error.runner_offline.details_description', defaultMessage: 'The background workspace running this assistant went offline or disconnected. Contact your workspace administrator if it does not recover shortly.', description: 'Explanation and recovery steps in a detailed agent error card'}),
        };
    case 'rate_limited':
        return {
            title: formatMessage({id: 'agent_harness.error.rate_limited.details_title', defaultMessage: 'Temporarily rate-limited', description: 'Detailed agent error card heading'}),
            description: formatMessage({id: 'agent_harness.error.rate_limited.details_description', defaultMessage: 'The AI provider is handling too many requests right now. Please try again in a moment.', description: 'Explanation and recovery steps in a detailed agent error card'}),
        };
    case 'timeout':
        return {
            title: formatMessage({id: 'agent_harness.error.timeout.details_title', defaultMessage: 'Request timed out', description: 'Detailed agent error card heading'}),
            description: formatMessage({id: 'agent_harness.error.timeout.details_description', defaultMessage: 'The assistant took too long to finish before the connection timed out. You can try running your request again.', description: 'Explanation and recovery steps in a detailed agent error card'}),
        };
    case 'empty_response':
        return {
            title: formatMessage({id: 'agent_harness.error.empty_response.details_title', defaultMessage: 'No response returned', description: 'Detailed agent error card heading'}),
            description: formatMessage({id: 'agent_harness.error.empty_response.details_description', defaultMessage: 'The agent finished without returning a response. You can try running your request again.', description: 'Explanation and recovery steps in a detailed agent error card'}),
        };
    default:
        return {
            title: formatMessage({id: 'agent_harness.error.provider_error.details_title', defaultMessage: "Assistant couldn't finish this request", description: 'Detailed agent error card heading'}),
            description: formatMessage({id: 'agent_harness.error.provider_error.details_description', defaultMessage: 'The AI provider returned an unexpected error. Try again, or switch to another model if the issue continues.', description: 'Explanation and recovery steps in a detailed agent error card'}),
        };
    }
}

// The server stores English fallback copy. Localize the known codes without changing
// the server's choice of recovery action, deadline or technical details.
function getChatErrorCopy(code: StructuredErrorCode, formatMessage: IntlShape['formatMessage']) {
    switch (code) {
    case 'quota_exceeded':
        return {
            title: formatMessage({id: 'agent_harness.error.quota_exceeded.title', defaultMessage: 'Usage limit reached'}),
            description: formatMessage({id: 'agent_harness.error.quota_exceeded.description', defaultMessage: 'Check your connected account for details, or try again when the limit resets.'}),
        };
    case 'auth_expired':
        return {
            title: formatMessage({id: 'agent_harness.error.auth_expired.title', defaultMessage: 'Sign in to the AI service again'}),
            description: formatMessage({id: 'agent_harness.error.auth_expired.description', defaultMessage: 'Reconnect your account in settings, then return to this task.'}),
        };
    case 'runner_offline':
        return {
            title: formatMessage({id: 'agent_harness.error.runner_offline.title', defaultMessage: 'The agent is offline'}),
            description: formatMessage({id: 'agent_harness.error.runner_offline.description', defaultMessage: 'Check the workspace status. If the problem continues, contact your administrator.'}),
        };
    case 'timeout':
        return {
            title: formatMessage({id: 'agent_harness.error.timeout.title', defaultMessage: 'The task took too long'}),
            description: formatMessage({id: 'agent_harness.error.timeout.description', defaultMessage: 'Check whether the agent completed any actions before trying again.'}),
        };
    case 'rate_limited':
        return {
            title: formatMessage({id: 'agent_harness.error.rate_limited.title', defaultMessage: 'Too many requests'}),
            description: formatMessage({id: 'agent_harness.error.rate_limited.description', defaultMessage: 'Wait a little before trying again.'}),
        };
    case 'empty_response':
        return {
            title: formatMessage({id: 'agent_harness.error.empty_response.title', defaultMessage: 'The agent finished without returning a response.'}),
            description: formatMessage({id: 'agent_harness.error.empty_response.description', defaultMessage: 'Try again to rerun this request.'}),
        };
    default:
        return {
            title: formatMessage({id: 'agent_harness.error.provider_error.title', defaultMessage: 'The agent could not finish the task'}),
            description: formatMessage({id: 'agent_harness.error.provider_error.description', defaultMessage: 'Check any actions already taken. You can then try again or choose another agent.'}),
        };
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
    const [techDetailsOpen, setTechDetailsOpen] = useState(false);
    const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string[]>>({});
    const [customByQuestion, setCustomByQuestion] = useState<Record<string, string>>({});
    const [freeformInput, setFreeformInput] = useState('');

    const isPending = request.status === 'pending';
    const questions = useMemo(() => extractQuestionsFromRequest(request), [request]);
    const allowForThread = useMemo(() => supportsThreadApproval(request), [request]);
    const technicalArgsPreview = useMemo(() => extractTechnicalArgumentsPreview(request), [request]);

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
    const plainSummary = buildHumanApprovalSummary(request, meta, formatMessage);
    const hasTechnicalDetails = Boolean(meta.command || meta.details.length > 0 || technicalArgsPreview);

    if (!isPending) {
        const {service, action} = getToolIdentity(request.payload || {});
        const resolvedLabel = [service, getActionLabel(action || request.kind, formatMessage)].filter(Boolean).join(' · ');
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
                <span className='AgentPost__resolvedTitle'>{resolvedLabel}</span>
                <span className='AgentPost__resolvedStatus'>{getStatusLabel(request.status, formatMessage)}</span>
            </div>
        );
    }

    return (
        <div
            className={`AgentPost__request AgentPost__request--${request.status}`}
            data-testid={`agent-runtime-request-${request.id}`}
        >
            <div className='AgentPost__requestHeader'>
                <span className='AgentPost__requestTitle'>
                    {request.kind === 'approval' && <ShieldCheckOutlineIcon size={15}/>}
                    <span>{meta.title}</span>
                </span>
                <span className={`AgentPost__statusPill AgentPost__statusPill--${request.status}`}>
                    {getStatusLabel(request.status, formatMessage)}
                </span>
            </div>

            {request.kind !== 'user_input' && (
                <p
                    className='AgentPost__requestReason'
                    data-testid={`agent-request-summary-${request.id}`}
                >
                    {plainSummary}
                </p>
            )}

            {request.kind === 'approval' && <ApprovalContext request={request}/>}

            {request.kind === 'user_input' && meta.reason && (
                <p className='AgentPost__requestReason'>{meta.reason}</p>
            )}

            {request.kind !== 'user_input' && hasTechnicalDetails && (
                <div className='AgentPost__techDetails'>
                    <button
                        type='button'
                        className='AgentPost__techDetailsToggle'
                        aria-expanded={techDetailsOpen}
                        onClick={() => setTechDetailsOpen((v) => !v)}
                        data-testid={`agent-request-tech-toggle-${request.id}`}
                    >
                        {techDetailsOpen ? <ChevronDownIcon size={14}/> : <ChevronRightIcon size={14}/>}
                        {techDetailsOpen ? (
                            <FormattedMessage
                                id='agent_harness.request.hide_technical_details'
                                defaultMessage='Hide technical details'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.request.show_technical_details'
                                defaultMessage='Show technical details'
                            />
                        )}
                    </button>
                    {techDetailsOpen && (
                        <div
                            className='AgentPost__techDetailsBody'
                            data-testid={`agent-request-tech-body-${request.id}`}
                        >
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
                            {technicalArgsPreview && (
                                <pre className='AgentPost__codeBlock'>
                                    <code>{technicalArgsPreview}</code>
                                </pre>
                            )}
                        </div>
                    )}
                </div>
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
                            defaultMessage='Allow once'
                            description='Only allow the current action, without changing access for this chat'
                        />
                    </button>
                    {allowForThread && (
                        <AllowInChatButton
                            key={request.id}
                            className='btn btn-tertiary btn-xs'
                            requestId={request.id}
                            disabled={submitting}
                            onApprove={() => handleAction('approved', {decision: 'acceptForSession'})}
                        />
                    )}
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
    disableInteractions: disableInteractionsProp,
    onClick,
}) => {
    const dispatch = useDispatch();
    const {formatMessage, formatDate, formatTime} = useIntl();

    const postProps = (post.props ?? {}) as Record<string, unknown>;
    const currentUserId = useSelector(getCurrentUserId);
    const requesterUserId = asString(postProps.llm_requester_user_id);
    const isHarnessNonOwner = Boolean(requesterUserId) && Boolean(currentUserId) && requesterUserId !== currentUserId;
    const disableInteractions = Boolean(disableInteractionsProp) || isHarnessNonOwner;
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
    const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
    const [errorTechOpen, setErrorTechOpen] = useState(false);
    const chatActions = useContext(AgentChatActionsContext);
    const [retryingRun, setRetryingRun] = useState(false);
    const [retryError, setRetryError] = useState<string | null>(null);
    const [cancelling, setCancelling] = useState(false);
    const [cancelError, setCancelError] = useState(false);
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
    const agentErrorCode = asString(postProps.agent_error_code) || asString(runDetail?.run?.error_code);

    const structuredError = useMemo<StructuredErrorInfo | null>(() => {
        const persisted = parseStructuredErrorProp(postProps.agent_error_structured);
        if (persisted) {
            return persisted;
        }
        if (agentErrorCode || agentErrorText) {
            return classifyClientError(agentErrorCode, agentErrorText);
        }
        return null;
    }, [postProps.agent_error_structured, agentErrorCode, agentErrorText]);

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
    // Never render plan_review cards inline (Bettermost cowork does not use plan review cards).
    const visibleRequests = useMemo<AgentRuntimeRequest[]>(() => {
        const filtered = mergedRequests.filter((req) => req.kind !== 'plan_review');
        if (!dockPendingRequests) {
            return filtered;
        }
        return filtered.filter((req) => req.status !== 'pending');
    }, [dockPendingRequests, mergedRequests]);

    const pendingInput = mergedRequests.some((req) => req.status === 'pending' && req.kind === 'user_input');
    const hasPendingRequest = mergedRequests.some((r) => r.status === 'pending' && r.kind !== 'plan_review');

    const effectiveStatus = useMemo(() => {
        if (stream?.cancelled) {
            return 'interrupted';
        }
        if (stream?.isStreaming) {
            if (pendingInput) {
                return 'waiting_input';
            }
            return hasPendingRequest ? 'waiting_approval' : 'running';
        }
        if (runDetail?.run?.status) {
            return runDetail.run.status;
        }
        return persistedStatus || 'completed';
    }, [stream?.cancelled, stream?.isStreaming, hasPendingRequest, pendingInput, runDetail?.run?.status, persistedStatus]);

    const isActive = Boolean(stream?.isStreaming) || ACTIVE_RUN_STATUSES.has(effectiveStatus);

    // Human-readable T3 Code WorkLog entries (internal interactive tools & raw JSON hidden).
    const workLogEntries = useMemo(
        () => buildWorkLogEntries(stepItems, toolCalls, formatMessage, {
            runStatus: isActive ? undefined : effectiveStatus,
        }),
        [stepItems, toolCalls, formatMessage, isActive, effectiveStatus],
    );

    const toggleStepExpanded = useCallback((entryId: string) => {
        setExpandedStepIds((prev) => ({
            ...prev,
            [entryId]: !prev[entryId],
        }));
    }, []);

    // Every run starts as "queued"; it only waits when another run is ahead of it.
    const runAheadId = useSelector((state: GlobalState) => (effectiveStatus === 'queued' ? getAgentThreadActiveRun(state, threadId)?.id : undefined));
    const isWaitingInQueue = Boolean(runAheadId) && runAheadId !== runId;

    // Outside the agent view nothing else loads the thread, and only its runs show what is ahead.
    const needsThreadDetail = useSelector((state: GlobalState) => effectiveStatus === 'queued' && !isHarnessNonOwner && Boolean(threadId) && !getAgentThreadDetail(state, threadId));
    useEffect(() => {
        if (needsThreadDetail) {
            dispatch(fetchHarnessThreadDetail(threadId));
        }
    }, [dispatch, needsThreadDetail, threadId]);

    // getAgentEnvironment is the viewer's own workspace; another requester's run
    // (shared-channel mention) executes in their workspace, so never infer its
    // wake state from ours.
    const environment = useSelector(getAgentEnvironment);
    const workspaceWaking = isActive && !stream?.isStreaming && !isHarnessNonOwner && (
        environment?.status === 'waking' || isEnvironmentAutoWakeable(environment)
    );
    const showWakingStatus = useDelayedFlag(workspaceWaking, WAKING_STATUS_DELAY_MS);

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
        setCancelError(false);

        // Without the thread fallback: it would also stop the thread's other tasks.
        const res = await dispatch(cancelAgentTurn(post.id));
        setCancelError(Boolean(res.error));
        setCancelling(false);
    }, [dispatch, post.id]);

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

    const handleOpenProviderSettings = useCallback((tab: 'providers' | 'workspace', intent?: 'details' | 'connect') => {
        dispatch(openAgentSettings({
            section: tab,
            focusProviderId: matchedProvider?.id,
            intent,
        }));
    }, [dispatch, matchedProvider?.id]);

    const handleRetryRun = useCallback(async () => {
        if (retryingRun) {
            return;
        }
        setRetryingRun(true);
        setRetryError(null);
        try {
            await Client4.regenerateAgentPost(post.id);
        } catch (err) {
            setRetryError(
                (err as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.error.retry_failed',
                    defaultMessage: 'Could not restart this request. Please try again.',
                }),
            );
        } finally {
            setRetryingRun(false);
        }
    }, [formatMessage, post.id, retryingRun]);

    const effectiveDriver = driverName || thread?.driver_kind || '';
    const messageId = isRHS ? `rhsPostMessageText_${post.id}` : `postMessageText_${post.id}`;

    const showStatusTag = effectiveStatus && effectiveStatus !== 'completed' && !(dockPendingRequests && hasPendingRequest);

    const showOtherAgent = Boolean((driverName && driverName !== thread?.driver_kind) || (modelName && modelName !== thread?.model));
    const showAgentHeader = !minimalPostChrome || showOtherAgent || effectiveStatus === 'interrupted' || (effectiveStatus === 'failed' && !structuredError);
    const activeStep = minimalPostChrome && isActive && !hasPendingRequest ?
        workLogEntries.findLast((entry) => entry.status === 'running') :
        undefined;
    const hasStepIssue = workLogEntries.some((entry) => entry.status === 'failed' || entry.status === 'rejected');
    const workLogSummary = useMemo(
        () => summarizeWorkLog(workLogEntries, {
            isStreaming: !minimalPostChrome && Boolean(stream?.isStreaming),
            reasoningText,
            formatMessage,
        }),
        [workLogEntries, stream?.isStreaming, reasoningText, minimalPostChrome, formatMessage],
    );

    const showStructuredErrorCard = effectiveStatus === 'failed' && Boolean(structuredError);
    const getErrorCopy = minimalPostChrome ? getChatErrorCopy : getDetailedErrorCopy;
    const errorCopy = structuredError && getErrorCopy(structuredError.code, formatMessage);
    const retryAfterLabel = useMemo(() => {
        const at = structuredError?.retry_after_at;
        const now = Date.now();
        if (!at || at <= now || !Number.isFinite(new Date(at).getTime())) {
            return null;
        }
        if (!minimalPostChrome) {
            const minutes = Math.ceil((at - now) / 60000);
            if (minutes < 60) {
                return formatMessage({
                    id: 'agent_harness.error.available_in_minutes',
                    defaultMessage: 'Available again in about {minutes, plural, one {# minute} other {# minutes}}.',
                    description: 'How long until the agent can retry after a temporary limit',
                }, {minutes});
            }
            return formatMessage({
                id: 'agent_harness.error.available_around',
                defaultMessage: 'Available again around {time}.',
                description: 'Local time when the agent can retry after a temporary limit',
            }, {time: formatTime(at, {hour: 'numeric', minute: '2-digit'})});
        }
        const time = formatDate(at, {day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit'});
        return formatMessage({id: 'agent_harness.error.available_after', defaultMessage: 'Try again after {time}.'}, {time});
    }, [structuredError?.retry_after_at, minimalPostChrome, formatDate, formatMessage, formatTime]);
    const hideDuplicateRawErrorBody = showStructuredErrorCard && Boolean(agentErrorText) && effectiveText.trim() === agentErrorText.trim();
    const {artifacts: textHtmlArtifacts, cleanedText: displayMessage} = useMemo(
        () => extractHTMLArtifactsFromText(effectiveText),
        [effectiveText],
    );
    const htmlArtifacts = useMemo(
        () => mergeHTMLArtifacts(extractHTMLArtifactsFromToolCalls(toolCalls), textHtmlArtifacts),
        [toolCalls, textHtmlArtifacts],
    );
    const hasDisplayMessage = displayMessage.trim().length > 0;
    const hasFileAttachments = Boolean(
        (post.file_ids && post.file_ids.length > 0) ||
        (post.metadata?.files && post.metadata.files.length > 0),
    );
    const showEmptyCompletedFallback =
        !isActive &&
        effectiveStatus === 'completed' &&
        !showStructuredErrorCard &&
        !hasDisplayMessage &&
        htmlArtifacts.length === 0 &&
        !hasFileAttachments &&
        workLogEntries.length === 0 &&
        visibleRequests.length === 0 &&
        !annotations.some((ann) => isSafeHttpUrl(ann.url));

    return (
        <div
            className={classNames('AgentPost', {
                'AgentPost--minimal': minimalPostChrome,
            })}
            data-testid={`agent-post-${post.id}`}
        >
            {showAgentHeader && (
                <div className='AgentPost__header'>
                    <div className='AgentPost__meta'>
                        {minimalPostChrome ? (
                            <>
                                {effectiveDriver && showOtherAgent && (
                                    <span className='AgentPost__providerIdentity'>
                                        <AgentProviderIcon
                                            driverKind={effectiveDriver}
                                            size={13}
                                        />
                                        <span>{effectiveDriver}</span>
                                    </span>
                                )}
                                {modelName && modelName !== thread?.model && (
                                    <span className='AgentPost__modelQuiet'>
                                        {effectiveDriver ? `· ${modelName}` : modelName}
                                    </span>
                                )}
                                {showStatusTag && (
                                    <span
                                        className={`AgentPost__statusDotLabel AgentPost__statusDotLabel--${effectiveStatus}`}
                                        role='status'
                                    >
                                        {getStatusLabel(effectiveStatus, formatMessage)}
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

                    {isActive && !isWaitingInQueue && !disableInteractions && !hideExecutionControls && (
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
            )}

            {isActive && !isWaitingInQueue && !disableInteractions && !hideExecutionControls && supportsSteer && steerOpen && (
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

            {isActive && !isWaitingInQueue && cancelError && (
                <div
                    className='AgentPost__errorText'
                    role='alert'
                >
                    <FormattedMessage
                        id='agent_harness.post.stop_error'
                        defaultMessage='Could not stop the agent. Please try again.'
                        description='Error after pressing Stop on a running answer'
                    />
                </div>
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

            {showStructuredErrorCard && structuredError && errorCopy && (
                <div
                    className={`AgentPost__errorCard AgentPost__errorCard--${structuredError.code}`}
                    role='alert'
                    data-testid={`agent-post-error-card-${post.id}`}
                >
                    <div className='AgentPost__errorCardHeader'>
                        <span className='AgentPost__errorCardIcon'>
                            {structuredError.code === 'auth_expired' && <KeyVariantIcon size={16}/>}
                            {(structuredError.code === 'quota_exceeded' || structuredError.code === 'rate_limited' || structuredError.code === 'timeout') && <ClockOutlineIcon size={16}/>}
                            {structuredError.code === 'runner_offline' && <ServerOutlineIcon size={16}/>}
                            {(structuredError.code === 'provider_error' || structuredError.code === 'empty_response') && <AlertCircleOutlineIcon size={16}/>}
                        </span>
                        <div className='AgentPost__errorCardCopy'>
                            <div className='AgentPost__errorCardTitle'>{errorCopy.title}</div>
                            <p className='AgentPost__errorCardDesc'>{errorCopy.description}</p>
                            {retryAfterLabel && (
                                <p
                                    className='AgentPost__errorCardHint'
                                    data-testid={`agent-post-error-retry-after-${post.id}`}
                                >
                                    {retryAfterLabel}
                                </p>
                            )}
                        </div>
                    </div>

                    {!disableInteractions && (
                        <div className='AgentPost__errorCardActions'>
                            {structuredError.recovery_action === 'reconnect_provider' && (
                                <button
                                    type='button'
                                    className='btn btn-primary btn-xs'
                                    onClick={() => handleOpenProviderSettings('providers', 'connect')}
                                    data-testid={`agent-post-error-action-reconnect-${post.id}`}
                                >
                                    <KeyVariantIcon size={13}/>
                                    <FormattedMessage
                                        id='agent_harness.error.reconnect_provider'
                                        defaultMessage='Reconnect provider'
                                    />
                                </button>
                            )}
                            {structuredError.recovery_action === 'retry' && (
                                <button
                                    type='button'
                                    className='btn btn-primary btn-xs'
                                    disabled={retryingRun || Boolean(chatActions && !chatActions.canRepeat(post))}
                                    onClick={chatActions ? () => chatActions.repeat(post) : handleRetryRun}
                                    data-testid={`agent-post-error-action-retry-${post.id}`}
                                >
                                    <RefreshIcon size={13}/>
                                    <FormattedMessage
                                        id='agent_harness.error.retry'
                                        defaultMessage='Try again'
                                    />
                                </button>
                            )}
                            {structuredError.recovery_action === 'wait_quota' && (
                                <button
                                    type='button'
                                    className='btn btn-tertiary btn-xs'
                                    onClick={() => handleOpenProviderSettings('providers', 'details')}
                                    data-testid={`agent-post-error-action-quota-${post.id}`}
                                >
                                    <FormattedMessage
                                        id='agent_harness.error.check_provider_plan'
                                        defaultMessage='Check provider settings'
                                    />
                                </button>
                            )}
                            {structuredError.recovery_action === 'contact_admin' && (
                                <button
                                    type='button'
                                    className='btn btn-tertiary btn-xs'
                                    onClick={() => handleOpenProviderSettings('workspace', 'details')}
                                    data-testid={`agent-post-error-action-admin-${post.id}`}
                                >
                                    <FormattedMessage
                                        id='agent_harness.error.check_workspace'
                                        defaultMessage='Workspace status'
                                    />
                                </button>
                            )}
                            {agentErrorText && (
                                <button
                                    type='button'
                                    className='AgentPost__techDetailsToggle'
                                    aria-expanded={errorTechOpen}
                                    onClick={() => setErrorTechOpen((v) => !v)}
                                    data-testid={`agent-post-error-details-toggle-${post.id}`}
                                >
                                    {errorTechOpen ? <ChevronDownIcon size={13}/> : <ChevronRightIcon size={13}/>}
                                    <FormattedMessage
                                        id='agent_harness.error.technical_details'
                                        defaultMessage='Technical details'
                                    />
                                </button>
                            )}
                        </div>
                    )}

                    {retryError && (
                        <div className='AgentPost__errorText'>{retryError}</div>
                    )}

                    {errorTechOpen && agentErrorText && (
                        <pre
                            className='AgentPost__codeBlock'
                            data-testid={`agent-post-run-error-${post.id}`}
                        >
                            <code>{agentErrorText}</code>
                        </pre>
                    )}
                </div>
            )}

            {(activeStep || workLogSummary.liveThoughtLine) && (
                <div
                    className='AgentPost__liveThought'
                    role='status'
                    data-testid={`agent-post-live-thought-${post.id}`}
                >
                    <span
                        className='AgentPost__liveThoughtDot'
                        aria-hidden='true'
                    />
                    <span>{activeStep ? getStepLabel(activeStep, formatMessage) : workLogSummary.liveThoughtLine}</span>
                </div>
            )}

            {reasoningText && !minimalPostChrome && (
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
                    <div
                        className='AgentPost__workLogSummaryBar'
                        data-testid={`agent-post-worklog-summary-${post.id}`}
                    >
                        {!minimalPostChrome && (
                            <div className='AgentPost__workLogGroups'>
                                {workLogSummary.groups.map((group) => (
                                    <span
                                        key={group.category}
                                        className={classNames('AgentPost__workLogGroupChip', {
                                            'AgentPost__workLogGroupChip--error': group.hasError,
                                            'AgentPost__workLogGroupChip--running': group.isRunning,
                                        })}
                                    >
                                        <WorkLogCategoryIcon category={group.category}/>
                                        <span>{group.summary}</span>
                                    </span>
                                ))}
                            </div>
                        )}
                        <button
                            type='button'
                            className='AgentPost__workLogDetailsBtn'
                            aria-expanded={stepsOpen}
                            onClick={() => setStepsOpen((v) => !v)}
                            data-testid={`agent-post-steps-toggle-${post.id}`}
                        >
                            {stepsOpen ? <ChevronDownIcon size={13}/> : <ChevronRightIcon size={13}/>}
                            {minimalPostChrome ? (
                                <>
                                    <FormattedMessage
                                        id='agent_harness.steps.summary'
                                        defaultMessage='{count, plural, one {# step} other {# steps}}'
                                        description='Expand or collapse the activity list of this agent response'
                                        values={{count: workLogEntries.length}}
                                    />
                                    {hasStepIssue && (
                                        <span className='AgentPost__stepIssue'>
                                            <FormattedMessage
                                                id='agent_harness.steps.incomplete'
                                                defaultMessage='Some steps did not finish'
                                                description='The agent encountered an error or a user declined a step'
                                            />
                                        </span>
                                    )}
                                </>
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.post.worklog_details'
                                    defaultMessage='Details'
                                />
                            )}
                        </button>
                    </div>
                    {stepsOpen && (
                        <ul
                            className='AgentPost__workLogList'
                            data-testid={`agent-post-steps-list-${post.id}`}
                        >
                            {workLogEntries.map((entry) => {
                                const details = entry.details;
                                const hasDetails = Boolean(
                                    details && (
                                        details.command ||
                                        details.cwd ||
                                        details.exitCode !== undefined ||
                                        details.output ||
                                        details.error ||
                                        details.argumentsText
                                    ),
                                );
                                const isStepExpanded = Boolean(hasDetails && expandedStepIds[entry.id]);
                                const stepDetailsId = `agent-post-step-details-${post.id}-${entry.id}`;
                                const rowContent = (
                                    <>
                                        {hasDetails && (
                                            <span className='AgentPost__workLogRowChevron'>
                                                {isStepExpanded ? <ChevronDownIcon size={12}/> : <ChevronRightIcon size={12}/>}
                                            </span>
                                        )}
                                        <span className='AgentPost__workLogRowIcon'>
                                            <WorkLogCategoryIcon category={entry.category}/>
                                        </span>
                                        <span className='AgentPost__workLogRowText'>
                                            <span className='AgentPost__workLogRowLabel'>
                                                {minimalPostChrome ? getStepLabel(entry, formatMessage) : entry.label}
                                            </span>
                                            {entry.errorDetail && (
                                                <span className='AgentPost__workLogRowError'>{entry.errorDetail}</span>
                                            )}
                                        </span>
                                        {(minimalPostChrome || entry.status === 'running' || entry.status === 'failed' || entry.status === 'rejected') && (
                                            <span className={`AgentPost__workLogRowStatus AgentPost__workLogRowStatus--${entry.status}`}>
                                                {getStatusLabel(entry.status, formatMessage)}
                                            </span>
                                        )}
                                    </>
                                );

                                return (
                                    <li
                                        key={entry.id}
                                        className={classNames('AgentPost__workLogRow', {
                                            'AgentPost__workLogRow--error': entry.status === 'failed' || entry.status === 'rejected' || entry.status === 'declined',
                                            'AgentPost__workLogRow--expandable': hasDetails,
                                        })}
                                    >
                                        {hasDetails ? (
                                            <button
                                                type='button'
                                                className='AgentPost__workLogRowToggle'
                                                aria-expanded={isStepExpanded}
                                                aria-controls={stepDetailsId}
                                                onClick={() => toggleStepExpanded(entry.id)}
                                                data-testid={`agent-post-step-toggle-${entry.id}`}
                                            >
                                                {rowContent}
                                            </button>
                                        ) : (
                                            <div className='AgentPost__workLogRowMain'>
                                                {rowContent}
                                            </div>
                                        )}
                                        {isStepExpanded && details && (
                                            <div
                                                id={stepDetailsId}
                                                className='AgentPost__workLogRowDetails'
                                                data-testid={`agent-post-step-details-${entry.id}`}
                                            >
                                                {details.cwd && (
                                                    <div className='AgentPost__workLogDetailMeta'>
                                                        <span className='AgentPost__workLogDetailLabel'>
                                                            <FormattedMessage
                                                                id='agent_harness.steps.detail.cwd'
                                                                defaultMessage='Directory'
                                                                description='Working directory label inside expanded agent step details'
                                                            />
                                                        </span>
                                                        <code className='AgentPost__workLogDetailInlineCode'>{details.cwd}</code>
                                                    </div>
                                                )}
                                                {details.command && (
                                                    <div className='AgentPost__workLogDetailBlock'>
                                                        <span className='AgentPost__workLogDetailLabel'>
                                                            <FormattedMessage
                                                                id='agent_harness.steps.detail.command'
                                                                defaultMessage='Command'
                                                                description='Shell command label inside expanded agent step details'
                                                            />
                                                        </span>
                                                        <pre className='AgentPost__codeBlock'>
                                                            <code>{details.command}</code>
                                                        </pre>
                                                    </div>
                                                )}
                                                {details.exitCode !== undefined && (
                                                    <div className='AgentPost__workLogDetailMeta'>
                                                        <span className='AgentPost__workLogDetailLabel'>
                                                            <FormattedMessage
                                                                id='agent_harness.steps.detail.exit_code'
                                                                defaultMessage='Exit code'
                                                                description='Exit code label inside expanded agent step details'
                                                            />
                                                        </span>
                                                        <span
                                                            className={classNames('AgentPost__workLogExitCode', {
                                                                'AgentPost__workLogExitCode--error': details.exitCode !== 0,
                                                            })}
                                                        >
                                                            {details.exitCode}
                                                        </span>
                                                    </div>
                                                )}
                                                {details.error && (
                                                    <div className='AgentPost__workLogDetailBlock'>
                                                        <span className='AgentPost__workLogDetailLabel'>
                                                            <FormattedMessage
                                                                id='agent_harness.steps.detail.error'
                                                                defaultMessage='Error'
                                                                description='Error message label inside expanded agent step details'
                                                            />
                                                        </span>
                                                        <pre className='AgentPost__codeBlock AgentPost__codeBlock--error'>
                                                            <code>{details.error}</code>
                                                        </pre>
                                                    </div>
                                                )}
                                                {details.output && (
                                                    <div className='AgentPost__workLogDetailBlock'>
                                                        <span className='AgentPost__workLogDetailLabel'>
                                                            <FormattedMessage
                                                                id='agent_harness.steps.detail.output'
                                                                defaultMessage='Output'
                                                                description='Command output label inside expanded agent step details'
                                                            />
                                                        </span>
                                                        <pre className='AgentPost__codeBlock'>
                                                            <code>{details.output}</code>
                                                        </pre>
                                                    </div>
                                                )}
                                                {!details.command && details.argumentsText && (
                                                    <div className='AgentPost__workLogDetailBlock'>
                                                        <span className='AgentPost__workLogDetailLabel'>
                                                            <FormattedMessage
                                                                id='agent_harness.steps.detail.parameters'
                                                                defaultMessage='Parameters'
                                                                description='Tool parameters label inside expanded agent step details'
                                                            />
                                                        </span>
                                                        <pre className='AgentPost__codeBlock'>
                                                            <code>{details.argumentsText}</code>
                                                        </pre>
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </li>
                                );
                            })}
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

            {!hideDuplicateRawErrorBody && (
                <div
                    id={messageId}
                    className='post-message__text AgentPost__markdown'
                    data-testid='post-message-text'
                    dir='auto'
                    onClick={onClick}
                >
                    {htmlArtifacts.length > 0 && (
                        <div className='AgentPost__deliverables'>
                            {htmlArtifacts.map((artifact) => (
                                <HTMLRenderCard
                                    key={artifact.artifactId}
                                    artifactId={artifact.artifactId}
                                    title={artifact.title}
                                    channelId={artifact.channelId || post.channel_id}
                                    initialHeight={artifact.height}
                                />
                            ))}
                        </div>
                    )}
                    {hasDisplayMessage && (
                        <HighlightCite
                            postId={post.id}
                            disabled={disableInteractions}
                        >
                            <PostMarkdown
                                message={displayMessage}
                                imageProps={imageProps}
                                options={options}
                                post={post}
                                channelId={post.channel_id}
                                showPostEditedIndicator={minimalPostChrome ? false : showPostEditedIndicator}
                                isRHS={isRHS}
                                disableInteractions={disableInteractions}
                            />
                        </HighlightCite>
                    )}
                    {!hasDisplayMessage && showEmptyCompletedFallback && (
                        <div
                            className='AgentPost__emptyFallback'
                            role='status'
                            data-testid={`agent-post-empty-fallback-${post.id}`}
                        >
                            <span className='AgentPost__emptyFallbackText'>
                                <FormattedMessage
                                    id='agent_harness.post.empty_completed'
                                    defaultMessage='The agent finished without returning a response.'
                                    description='Fallback notice shown when a completed agent post has no message, steps, files, or artifacts'
                                />
                            </span>
                            {!disableInteractions && (
                                <button
                                    type='button'
                                    className='btn btn-tertiary btn-xs AgentPost__emptyFallbackRetryBtn'
                                    disabled={retryingRun || Boolean(chatActions && !chatActions.canRepeat(post))}
                                    onClick={chatActions ? () => chatActions.repeat(post) : handleRetryRun}
                                    data-testid={`agent-post-empty-fallback-retry-${post.id}`}
                                >
                                    <RefreshIcon size={13}/>
                                    <FormattedMessage
                                        id='agent_harness.error.retry'
                                        defaultMessage='Try again'
                                    />
                                </button>
                            )}
                            {retryError && (
                                <div className='AgentPost__errorText'>{retryError}</div>
                            )}
                        </div>
                    )}
                    {!hasDisplayMessage && !showEmptyCompletedFallback && htmlArtifacts.length === 0 && isActive && !hasPendingRequest && !activeStep && (
                        <span
                            className='AgentPost__placeholder'
                            data-testid={`agent-post-placeholder-${post.id}`}
                        >
                            {isWaitingInQueue && (
                                <FormattedMessage
                                    id='agent_harness.post.queued'
                                    defaultMessage='Queued. Starts after the current task.'
                                    description='Agent reply placeholder: the message waits until the agent finishes an earlier one'
                                />
                            )}
                            {!isWaitingInQueue && (showWakingStatus ? (
                                <FormattedMessage
                                    id='agent_harness.post.waking_workspace'
                                    defaultMessage='Waking up workspace...'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.post.working'
                                    defaultMessage='Working...'
                                />
                            ))}
                            {isWaitingInQueue && !disableInteractions && (
                                <Button
                                    type='button'
                                    className='AgentPost__cancelQueuedBtn'
                                    emphasis='tertiary'
                                    size='x-small'
                                    disabled={cancelling}
                                    onClick={handleCancel}
                                    data-testid={`agent-post-cancel-queued-${post.id}`}
                                >
                                    <FormattedMessage
                                        id='agent_harness.post.cancel_queued'
                                        defaultMessage='Cancel'
                                        description='Button: remove a message from the queue before the agent starts it'
                                    />
                                </Button>
                            )}
                            {isWaitingInQueue && cancelError && (
                                <span
                                    className='AgentPost__errorText'
                                    role='alert'
                                >
                                    <FormattedMessage
                                        id='agent_harness.post.cancel_queued_error'
                                        defaultMessage='Could not cancel this message. Please try again.'
                                        description='Error after pressing Cancel on a queued message'
                                    />
                                </span>
                            )}
                        </span>
                    )}
                    {stream?.isStreaming && !hasPendingRequest && (
                        <span
                            className='AgentPost__cursor'
                            aria-hidden='true'
                        />
                    )}
                </div>
            )}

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
