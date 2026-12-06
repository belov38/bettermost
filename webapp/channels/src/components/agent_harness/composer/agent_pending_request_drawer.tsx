// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {
    CheckIcon,
    ChevronDownIcon,
    ChevronUpIcon,
    CloseIcon,
    HelpCircleOutlineIcon,
    ShieldOutlineIcon,
} from '@mattermost/compass-icons/components';
import type {AgentRuntimeRequest} from '@mattermost/types/agent_harness';

import {
    extractQuestionsFromRequest,
    getRuntimeRequestMeta,
} from 'components/agent_harness/runtime_request_utils';

type RequestDraftState = {
    questionIndex: number;
    selectedByQuestion: Record<string, string[]>;
    customByQuestion: Record<string, string>;
    freeformInput: string;
};

const EMPTY_DRAFT: RequestDraftState = {
    questionIndex: 0,
    selectedByQuestion: {},
    customByQuestion: {},
    freeformInput: '',
};

export type Props = {
    request: AgentRuntimeRequest;
    pendingCount?: number;
    disabled?: boolean;
    onRespond: (
        requestId: string,
        status: 'approved' | 'rejected' | 'answered',
        response?: Record<string, unknown>,
    ) => Promise<string | null>;
};

const AgentPendingRequestDrawer: React.FC<Props> = ({
    request,
    pendingCount = 1,
    disabled = false,
    onRespond,
}) => {
    const {formatMessage} = useIntl();
    const [collapsed, setCollapsed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [draftsByRequestId, setDraftsByRequestId] = useState<Record<string, RequestDraftState>>({});
    const [expandedDetailsByRequestId, setExpandedDetailsByRequestId] = useState<Record<string, boolean>>({});
    const detailsExpanded = Boolean(expandedDetailsByRequestId[request.id]);

    const currentDraft = draftsByRequestId[request.id] ?? EMPTY_DRAFT;

    const updateDraft = useCallback((updater: (prev: RequestDraftState) => RequestDraftState) => {
        setDraftsByRequestId((prev) => ({
            ...prev,
            [request.id]: updater(prev[request.id] ?? EMPTY_DRAFT),
        }));
    }, [request.id]);

    const questions = useMemo(() => extractQuestionsFromRequest(request), [request]);
    const clampedIndex = Math.min(currentDraft.questionIndex, Math.max(0, questions.length - 1));
    const activeQuestion = questions[clampedIndex];
    const isLastQuestion = clampedIndex >= questions.length - 1;

    const handleAction = useCallback(async (
        status: 'approved' | 'rejected' | 'answered',
        response?: Record<string, unknown>,
    ) => {
        setSubmitting(true);
        setErrorText(null);
        const err = await onRespond(request.id, status, response);
        setSubmitting(false);
        if (err) {
            setErrorText(err);
            return;
        }
        setDraftsByRequestId((prev) => {
            const next = {...prev};
            delete next[request.id];
            return next;
        });
    }, [onRespond, request.id]);

    const toggleOption = useCallback((qId: string, label: string, multiSelect: boolean) => {
        updateDraft((prev) => {
            const current = prev.selectedByQuestion[qId] ?? [];
            if (multiSelect) {
                const exists = current.includes(label);
                return {
                    ...prev,
                    selectedByQuestion: {
                        ...prev.selectedByQuestion,
                        [qId]: exists ? current.filter((v) => v !== label) : [...current, label],
                    },
                };
            }
            const nextSelected = current[0] === label ? [] : [label];
            return {
                ...prev,
                selectedByQuestion: {
                    ...prev.selectedByQuestion,
                    [qId]: nextSelected,
                },

                // Single-choice option and custom text are mutually exclusive.
                customByQuestion: nextSelected.length > 0 ?
                    {...prev.customByQuestion, [qId]: ''} :
                    prev.customByQuestion,
            };
        });
    }, [updateDraft]);

    const handleCustomTextChange = useCallback((qId: string, value: string, multiSelect: boolean) => {
        updateDraft((prev) => ({
            ...prev,
            customByQuestion: {
                ...prev.customByQuestion,
                [qId]: value,
            },

            // For single-choice questions, typing custom text clears the chosen preset option.
            selectedByQuestion: !multiSelect && value.trim().length > 0 ?
                {...prev.selectedByQuestion, [qId]: []} :
                prev.selectedByQuestion,
        }));
    }, [updateDraft]);

    // Scoped keyboard shortcut: 1-9 selects options only when focus is inside the drawer.
    const handleDrawerKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        if (request.kind !== 'user_input' || !activeQuestion || collapsed || disabled || submitting) {
            return;
        }
        if (event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }
        const target = event.target;
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
            return;
        }
        if (target instanceof HTMLElement && target.isContentEditable) {
            return;
        }
        const digit = Number.parseInt(event.key, 10);
        if (Number.isNaN(digit) || digit < 1 || digit > 9) {
            return;
        }
        const opt = activeQuestion.options[digit - 1];
        if (!opt) {
            return;
        }
        event.preventDefault();
        toggleOption(activeQuestion.id, opt.label, activeQuestion.multiSelect);
    }, [request.kind, activeQuestion, collapsed, disabled, submitting, toggleOption]);

    const submitUserInput = useCallback((e: React.FormEvent) => {
        e.preventDefault();
        if (questions.length > 0) {
            if (!isLastQuestion) {
                updateDraft((prev) => ({
                    ...prev,
                    questionIndex: Math.min(prev.questionIndex + 1, questions.length - 1),
                }));
                return;
            }

            // Canonical per-question `{answers: string[]}` shape understood by both runner and projector.
            const answers: Record<string, {answers: string[]}> = {};
            for (const q of questions) {
                const selected = currentDraft.selectedByQuestion[q.id] ?? [];
                const custom = q.allowFreeForm ? (currentDraft.customByQuestion[q.id] ?? '').trim() : '';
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
        handleAction('answered', {answer: currentDraft.freeformInput.trim()});
    }, [questions, isLastQuestion, currentDraft, updateDraft, handleAction]);

    const defaultTitle = request.kind === 'user_input' ?
        formatMessage({id: 'agent_harness.request.user_input', defaultMessage: 'Question from agent'}) :
        formatMessage({id: 'agent_harness.request.approval', defaultMessage: 'Approval required'});

    const meta = getRuntimeRequestMeta(request, defaultTitle);
    const headerLabel = (request.kind === 'user_input' && activeQuestion?.header) ?
        activeQuestion.header :
        meta.title;
    const collapsedPreview = request.kind === 'user_input' ?
        (activeQuestion?.question || meta.reason || defaultTitle) :
        (meta.command || meta.details[0] || meta.reason || defaultTitle);

    const isUserInput = request.kind === 'user_input';
    const currentSelected = activeQuestion ? (currentDraft.selectedByQuestion[activeQuestion.id] ?? []) : [];
    const currentCustom = activeQuestion ? (currentDraft.customByQuestion[activeQuestion.id] ?? '') : '';
    const hasCurrentAnswer = activeQuestion ?
        (currentSelected.length > 0 || (activeQuestion.allowFreeForm && currentCustom.trim().length > 0)) :
        currentDraft.freeformInput.trim().length > 0;

    return (
        <div
            className={classNames('AgentPendingDrawer', {
                'AgentPendingDrawer--collapsed': collapsed,
            })}
            tabIndex={-1}
            onKeyDown={handleDrawerKeyDown}
            data-testid={`agent-pending-drawer-${request.id}`}
        >
            <button
                type='button'
                className='AgentPendingDrawer__header'
                aria-expanded={!collapsed}
                onClick={() => setCollapsed((v) => !v)}
                data-testid='agent-pending-drawer-toggle'
            >
                <span className='AgentPendingDrawer__headerIcon'>
                    {isUserInput ? <HelpCircleOutlineIcon size={15}/> : <ShieldOutlineIcon size={15}/>}
                </span>
                <span className='AgentPendingDrawer__headerTitle'>{headerLabel}</span>
                {collapsed && (
                    <span className='AgentPendingDrawer__headerPreview'>{collapsedPreview}</span>
                )}
                <span className='AgentPendingDrawer__headerRight'>
                    {pendingCount > 1 && (
                        <span
                            className='AgentPendingDrawer__pendingBadge'
                            data-testid='agent-pending-drawer-queue-count'
                        >
                            <FormattedMessage
                                id='agent_harness.request.pending_count'
                                defaultMessage='1 of {count}'
                                values={{count: pendingCount}}
                            />
                        </span>
                    )}
                    {isUserInput && questions.length > 1 && (
                        <span className='AgentPendingDrawer__counter'>
                            {`${clampedIndex + 1}/${questions.length}`}
                        </span>
                    )}
                    <span className='AgentPendingDrawer__chevron'>
                        {collapsed ? <ChevronUpIcon size={15}/> : <ChevronDownIcon size={15}/>}
                    </span>
                </span>
            </button>

            {!collapsed && isUserInput && (
                <form
                    className='AgentPendingDrawer__form'
                    onSubmit={submitUserInput}
                >
                    <div className='AgentPendingDrawer__scrollBody'>
                        {activeQuestion ? (
                            <>
                                <p className='AgentPendingDrawer__question'>
                                    {activeQuestion.question}
                                </p>
                                {activeQuestion.multiSelect && (
                                    <p className='AgentPendingDrawer__hint'>
                                        <FormattedMessage
                                            id='agent_harness.request.multi_select_hint'
                                            defaultMessage='Select one or more options.'
                                        />
                                    </p>
                                )}
                                {activeQuestion.options.length > 0 && (
                                    <div className='AgentPendingDrawer__options'>
                                        {activeQuestion.options.map((opt, idx) => {
                                            const active = currentSelected.includes(opt.label);
                                            return (
                                                <button
                                                    key={opt.label}
                                                    type='button'
                                                    disabled={disabled || submitting}
                                                    className={classNames('AgentPendingDrawer__option', {
                                                        'AgentPendingDrawer__option--selected': active,
                                                    })}
                                                    aria-pressed={active}
                                                    onClick={() => toggleOption(activeQuestion.id, opt.label, activeQuestion.multiSelect)}
                                                >
                                                    <span className='AgentPendingDrawer__optionText'>
                                                        <span className='AgentPendingDrawer__optionLabel'>{opt.label}</span>
                                                        {opt.description && opt.description !== opt.label && (
                                                            <span className='AgentPendingDrawer__optionDesc'>{opt.description}</span>
                                                        )}
                                                    </span>
                                                    <span className='AgentPendingDrawer__optionTrailing'>
                                                        {active && (
                                                            <CheckIcon
                                                                size={14}
                                                                className='AgentPendingDrawer__checkIcon'
                                                            />
                                                        )}
                                                        {!active && idx < 9 && (
                                                            <kbd className='AgentPendingDrawer__kbd'>{idx + 1}</kbd>
                                                        )}
                                                    </span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                )}
                                {activeQuestion.allowFreeForm && (
                                    <input
                                        type='text'
                                        className='AgentPendingDrawer__input'
                                        value={currentCustom}
                                        disabled={disabled || submitting}
                                        onChange={(e) => handleCustomTextChange(activeQuestion.id, e.target.value, activeQuestion.multiSelect)}
                                        placeholder={activeQuestion.options.length > 0 ?
                                            formatMessage({
                                                id: 'agent_harness.request.custom_answer_placeholder',
                                                defaultMessage: 'Or enter a custom response...',
                                            }) :
                                            formatMessage({
                                                id: 'agent_harness.request.input_placeholder',
                                                defaultMessage: 'Enter your response...',
                                            })}
                                        data-testid={`agent-drawer-custom-input-${request.id}`}
                                    />
                                )}
                            </>
                        ) : (
                            <>
                                {meta.reason && (
                                    <p className='AgentPendingDrawer__question'>{meta.reason}</p>
                                )}
                                <input
                                    type='text'
                                    className='AgentPendingDrawer__input'
                                    value={currentDraft.freeformInput}
                                    disabled={disabled || submitting}
                                    onChange={(e) => updateDraft((prev) => ({...prev, freeformInput: e.target.value}))}
                                    placeholder={formatMessage({
                                        id: 'agent_harness.request.input_placeholder',
                                        defaultMessage: 'Enter your response...',
                                    })}
                                    data-testid={`agent-drawer-freeform-input-${request.id}`}
                                />
                            </>
                        )}
                        {errorText && (
                            <div
                                className='AgentPendingDrawer__error'
                                role='alert'
                            >
                                {errorText}
                            </div>
                        )}
                    </div>

                    <div className='AgentPendingDrawer__footer'>
                        <button
                            type='button'
                            className='AgentPendingDrawer__ghostBtn'
                            disabled={disabled || submitting}
                            onClick={() => handleAction('rejected', {decision: 'decline'})}
                            data-testid={`agent-request-cancel-${request.id}`}
                        >
                            <FormattedMessage
                                id='agent_harness.request.dismiss'
                                defaultMessage='Cancel'
                            />
                        </button>
                        <div className='AgentPendingDrawer__actionsRight'>
                            {questions.length > 1 && clampedIndex > 0 && (
                                <button
                                    type='button'
                                    className='AgentPendingDrawer__ghostBtn'
                                    disabled={disabled || submitting}
                                    onClick={() => updateDraft((prev) => ({
                                        ...prev,
                                        questionIndex: Math.max(0, prev.questionIndex - 1),
                                    }))}
                                >
                                    <FormattedMessage
                                        id='agent_harness.request.previous'
                                        defaultMessage='Previous'
                                    />
                                </button>
                            )}
                            <button
                                type='submit'
                                className='AgentPendingDrawer__primaryBtn'
                                disabled={disabled || submitting || !hasCurrentAnswer}
                                data-testid={`agent-request-submit-${request.id}`}
                            >
                                {isLastQuestion ? (
                                    <FormattedMessage
                                        id='agent_harness.request.submit'
                                        defaultMessage='Submit'
                                    />
                                ) : (
                                    <FormattedMessage
                                        id='agent_harness.request.next'
                                        defaultMessage='Next'
                                    />
                                )}
                            </button>
                        </div>
                    </div>
                </form>
            )}

            {!collapsed && !isUserInput && (
                <div className='AgentPendingDrawer__approval'>
                    <div className='AgentPendingDrawer__scrollBody'>
                        {meta.reason && (
                            <p className='AgentPendingDrawer__question'>{meta.reason}</p>
                        )}
                        {meta.command && (
                            <pre
                                className='AgentPendingDrawer__command'
                                data-testid={`agent-drawer-command-${request.id}`}
                            >
                                <code>{meta.command}</code>
                            </pre>
                        )}
                        {meta.details.length > 0 && (() => {
                            const COLLAPSED_DETAIL_LIMIT = 4;
                            const hasOverflow = meta.details.length > COLLAPSED_DETAIL_LIMIT;
                            const visibleDetails = hasOverflow && !detailsExpanded ?
                                meta.details.slice(0, COLLAPSED_DETAIL_LIMIT) :
                                meta.details;
                            return (
                                <div className='AgentPendingDrawer__detailsWrap'>
                                    <ul
                                        className='AgentPendingDrawer__details'
                                        data-testid={`agent-drawer-details-${request.id}`}
                                    >
                                        {visibleDetails.map((line, index) => (
                                            <li key={`${index}-${line}`}>{line}</li>
                                        ))}
                                    </ul>
                                    {hasOverflow && (
                                        <button
                                            type='button'
                                            className='AgentPendingDrawer__detailsToggle'
                                            onClick={() => setExpandedDetailsByRequestId((prev) => ({
                                                ...prev,
                                                [request.id]: !prev[request.id],
                                            }))}
                                            data-testid={`agent-drawer-details-toggle-${request.id}`}
                                        >
                                            {detailsExpanded ? (
                                                <FormattedMessage
                                                    id='agent_harness.request.show_fewer_details'
                                                    defaultMessage='Show fewer'
                                                />
                                            ) : (
                                                <FormattedMessage
                                                    id='agent_harness.request.show_all_details'
                                                    defaultMessage='Show all {count} items'
                                                    values={{count: meta.details.length}}
                                                />
                                            )}
                                        </button>
                                    )}
                                </div>
                            );
                        })()}
                        {!meta.reason && !meta.command && meta.details.length === 0 && (
                            <p className='AgentPendingDrawer__question'>
                                <FormattedMessage
                                    id='agent_harness.request.generic_approval_summary'
                                    defaultMessage='The agent is requesting permission to continue this action.'
                                />
                            </p>
                        )}
                        {errorText && (
                            <div
                                className='AgentPendingDrawer__error'
                                role='alert'
                            >
                                {errorText}
                            </div>
                        )}
                    </div>

                    <div className='AgentPendingDrawer__footer'>
                        <button
                            type='button'
                            className='AgentPendingDrawer__dangerBtn'
                            disabled={disabled || submitting}
                            onClick={() => handleAction('rejected', {decision: 'decline'})}
                            data-testid={`agent-request-deny-${request.id}`}
                        >
                            <CloseIcon size={14}/>
                            <FormattedMessage
                                id='agent_harness.request.deny'
                                defaultMessage='Deny'
                            />
                        </button>
                        <button
                            type='button'
                            className='AgentPendingDrawer__primaryBtn'
                            disabled={disabled || submitting}
                            onClick={() => handleAction('approved', {decision: 'accept'})}
                            data-testid={`agent-request-approve-${request.id}`}
                        >
                            <CheckIcon size={14}/>
                            <FormattedMessage
                                id='agent_harness.request.approve'
                                defaultMessage='Approve'
                            />
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AgentPendingRequestDrawer;
