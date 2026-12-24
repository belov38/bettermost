// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ChevronUpIcon,
    CloseIcon,
    HelpCircleOutlineIcon,
    PaperclipIcon,
    ShieldOutlineIcon,
} from '@mattermost/compass-icons/components';
import {Button} from '@mattermost/compass-ui/components/button';
import {Icon} from '@mattermost/compass-ui/components/icon';
import type {AgentRuntimeRequest} from '@mattermost/types/agent_harness';

import {AllowInChatButton, ApprovalContext} from 'components/agent_harness/approval_actions';
import {
    asRecord,
    extractQuestionsFromRequest,
    getToolArguments,
    getToolIdentity,
    getRuntimeRequestMeta,
} from 'components/agent_harness/runtime_request_utils';

import {generateId} from 'utils/utils';

import AttachmentChips from './attachment_chips';
import {prepareFilesForAttachment} from './image_compression';
import {getDraftAttachments, updateDraftAttachments, uploadDraftAttachment, useDraftAttachments} from './upload_attachments';

// The server takes this many files in one answer, and the runner downloads no more than these sizes.
const MAX_ANSWER_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ANSWER_BYTES = 50 * 1024 * 1024;

function answerFilesKey(requestId: string, questionId: string) {
    return `answer:${requestId}:${questionId}`;
}

export function supportsThreadApproval(request: AgentRuntimeRequest): boolean {
    if (request.kind !== 'approval') {
        return false;
    }
    const payload = asRecord(request.payload);
    if (!payload) {
        return true;
    }
    if (
        payload.suppress_always_allow === true ||
        payload.suppressAlwaysAllowRule === true ||
        payload.allow_session === false ||
        payload.allows_session === false ||
        payload.supports_session_approval === false ||
        payload.allow_for_thread === false
    ) {
        return false;
    }
    return true;
}

export function buildHumanApprovalSummary(
    request: AgentRuntimeRequest,
    meta: ReturnType<typeof getRuntimeRequestMeta>,
    formatMessage: ReturnType<typeof useIntl>['formatMessage'],
): string {
    if (meta.reason) {
        return meta.reason;
    }
    const payload = asRecord(request.payload) || {};
    const {service, action} = getToolIdentity(payload);
    if (service) {
        return formatMessage({
            id: 'agent_harness.request.review_service',
            defaultMessage: 'Check the details before allowing this action.',
            description: 'Reminder before authorizing an action in a connected service',
        });
    }
    const toolName = action.toLowerCase();
    if (payload.approval_type === 'file_change' || toolName.includes('edit') || toolName.includes('write')) {
        return formatMessage({
            id: 'agent_harness.request.review_files',
            defaultMessage: 'The agent wants to change files. Review the details before allowing changes.',
            description: 'Request to change files in the agent workspace',
        });
    }
    if (payload.approval_type === 'permissions') {
        return formatMessage({
            id: 'agent_harness.request.review_permissions',
            defaultMessage: 'The agent needs additional access to continue.',
            description: 'Agent requests more permissions for the current task',
        });
    }
    if (meta.command) {
        return formatMessage({
            id: 'agent_harness.request.review_command',
            defaultMessage: 'The agent wants to run a command. Review it before continuing.',
            description: 'Request to run a command in the agent workspace',
        });
    }
    return formatMessage({
        id: 'agent_harness.request.review_action',
        defaultMessage: 'The agent needs your permission to continue.',
        description: 'Fallback when an agent requests permission without specifying a reason',
    });
}

export function extractTechnicalArgumentsPreview(request: AgentRuntimeRequest): string {
    const payload = asRecord(request.payload);
    const args = getToolArguments(payload);
    if (!args || Object.keys(args).length === 0) {
        return '';
    }
    try {
        return JSON.stringify(args, (key, value) => {
            const sensitive = /content[_-]?bytes|password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key/i;
            return sensitive.test(key) ? '••••••' : value;
        }, 2);
    } catch {
        return '';
    }
}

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

    // Channel that receives files added to answers. Without it, answers are text only.
    uploadChannelId?: string;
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
    uploadChannelId,
    onRespond,
}) => {
    const {formatMessage} = useIntl();
    const [collapsed, setCollapsed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [draftsByRequestId, setDraftsByRequestId] = useState<Record<string, RequestDraftState>>({});
    const [expandedDetailsByRequestId, setExpandedDetailsByRequestId] = useState<Record<string, boolean>>({});
    const [techDetailsOpenByRequestId, setTechDetailsOpenByRequestId] = useState<Record<string, boolean>>({});
    const detailsExpanded = Boolean(expandedDetailsByRequestId[request.id]);
    const techDetailsOpen = Boolean(techDetailsOpenByRequestId[request.id]);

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

    const canAttach = Boolean(uploadChannelId && activeQuestion?.allowFreeForm && !activeQuestion.exactValue);
    const filesKey = canAttach ? answerFilesKey(request.id, activeQuestion.id) : '';
    const files = useDraftAttachments(filesKey);
    const filesReady = files.every((file) => file.fileId && !file.error);
    const fileInputRef = useRef<HTMLInputElement>(null);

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
        for (const q of questions) {
            updateDraftAttachments(answerFilesKey(request.id, q.id), () => []);
        }
        setDraftsByRequestId((prev) => {
            const next = {...prev};
            delete next[request.id];
            return next;
        });
    }, [onRespond, request.id, questions]);

    const toggleOption = useCallback((qId: string, label: string, multiSelect: boolean) => {
        if (!multiSelect) {
            updateDraftAttachments(answerFilesKey(request.id, qId), () => []);
        }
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
    }, [request.id, updateDraft]);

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

    const addFiles = async (picked: File[]) => {
        if (!canAttach || !activeQuestion || !picked.length || disabled || submitting) {
            return;
        }

        const attached = questions.flatMap((q) => getDraftAttachments(answerFilesKey(request.id, q.id)));
        if (attached.length + picked.length > MAX_ANSWER_FILES) {
            setErrorText(formatMessage({
                id: 'agent_harness.request.too_many_files',
                defaultMessage: 'You can attach up to {max, number} files to one answer.',
                description: 'Shown when the user picks too many files for an answer to an agent; none of the picked files is added',
            }, {max: MAX_ANSWER_FILES}));
            return;
        }
        setErrorText(null);

        // A file is an own answer, so like custom text it replaces a single ready-made option.
        if (!activeQuestion.multiSelect) {
            updateDraft((prev) => ({...prev, selectedByQuestion: {...prev.selectedByQuestion, [activeQuestion.id]: []}}));
        }

        // The shared draft holds each file from the start: the answer waits for it, also after the
        // user leaves this chat and returns, and a file removed from the draft is not uploaded.
        const pending = picked.map((file) => ({id: generateId(), name: file.name, size: file.size, uploading: true}));
        updateDraftAttachments(filesKey, (prev) => [...prev, ...pending]);
        for (const [index, {id, name}] of pending.entries()) {
            // eslint-disable-next-line no-await-in-loop
            const prepared = await prepareFilesForAttachment([picked[index]]).catch(() => ({files: []}));
            if (prepared.files.length === 0) {
                const error = formatMessage({
                    id: 'agent_harness.request.file_unreadable',
                    defaultMessage: 'Could not prepare this image. Try a smaller JPG or PNG.',
                    description: 'Shown next to the name of an image that could not be added to an answer',
                });
                updateDraftAttachments(filesKey, (prev) => prev.map((file) => (file.id === id ? {id, name, error} : file)));
                continue;
            }
            const size = prepared.files[0].size;
            if (size > MAX_FILE_BYTES) {
                const error = formatMessage({
                    id: 'agent_harness.request.file_too_large',
                    defaultMessage: 'This file is larger than 25 MB.',
                    description: 'Shown next to the name of a file that is too large for an answer to an agent',
                });
                updateDraftAttachments(filesKey, (prev) => prev.map((file) => (file.id === id ? {id, name, size, error} : file)));
                continue;
            }

            // Compression changes the size of an image.
            updateDraftAttachments(filesKey, (prev) => prev.map((file) => (file.id === id ? {...file, size} : file)));
            uploadDraftAttachment(filesKey, id, prepared.files[0], uploadChannelId ?? '', formatMessage({
                id: 'agent_harness.composer.upload_failed',
                defaultMessage: 'Upload failed',
            }));
        }
    };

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
            setErrorText(null);
            if (!isLastQuestion) {
                updateDraft((prev) => ({
                    ...prev,
                    questionIndex: Math.min(prev.questionIndex + 1, questions.length - 1),
                }));
                return;
            }

            const totalBytes = questions.
                flatMap((q) => getDraftAttachments(answerFilesKey(request.id, q.id))).
                reduce((total, file) => total + (file.size ?? 0), 0);
            if (totalBytes > MAX_ANSWER_BYTES) {
                setErrorText(formatMessage({
                    id: 'agent_harness.request.files_too_large',
                    defaultMessage: 'Files in one answer can be up to 50 MB in total. Remove some of them.',
                    description: 'Shown when the user submits an answer to an agent with too much file data',
                }));
                return;
            }

            // Canonical per-question `{answers: string[]}` shape understood by both runner and projector.
            // An answer with files keeps its own text apart, because the runner adds the file paths to it.
            const answers: Record<string, {answers: string[]} | {selected: string[]; custom: string; file_ids: string[]}> = {};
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
                const fileIds = q.allowFreeForm ? getDraftAttachments(answerFilesKey(request.id, q.id)).flatMap((file) => file.fileId ?? []) : [];
                answers[q.id] = fileIds.length > 0 ? {selected, custom, file_ids: fileIds} : {answers: combined};
            }
            handleAction('answered', {answers});
            return;
        }
        handleAction('answered', {answer: currentDraft.freeformInput.trim()});
    }, [request.id, questions, isLastQuestion, currentDraft, updateDraft, handleAction, formatMessage]);

    const defaultTitle = request.kind === 'user_input' ?
        formatMessage({id: 'agent_harness.request.user_input', defaultMessage: 'Question from agent'}) :
        formatMessage({id: 'agent_harness.request.approval', defaultMessage: 'Approval required'});

    const meta = getRuntimeRequestMeta(request, defaultTitle);
    const plainSummary = buildHumanApprovalSummary(request, meta, formatMessage);

    // This drawer only shows one action at a time. An approval for the
    // entire conversation would also authorize actions hidden in the queue.
    const allowForThread = !disabled && pendingCount === 1 && supportsThreadApproval(request);
    const technicalArgsPreview = useMemo(() => extractTechnicalArgumentsPreview(request), [request]);
    const hasTechnicalDetails = Boolean(meta.command || meta.details.length > 0 || technicalArgsPreview);

    // Legacy plan_review requests are never rendered as generic approvals in Bettermost cowork.
    if (request.kind === 'plan_review' || request.status !== 'pending') {
        return null;
    }

    const headerLabel = (request.kind === 'user_input' && activeQuestion?.header) ?
        activeQuestion.header :
        meta.title;
    const collapsedPreview = request.kind === 'user_input' ?
        (activeQuestion?.question || meta.reason || defaultTitle) :
        plainSummary;

    const isUserInput = request.kind === 'user_input';
    const currentSelected = activeQuestion ? (currentDraft.selectedByQuestion[activeQuestion.id] ?? []) : [];
    const currentCustom = activeQuestion ? (currentDraft.customByQuestion[activeQuestion.id] ?? '') : '';
    const hasCurrentAnswer = activeQuestion ?
        (currentSelected.length > 0 || files.length > 0 || (activeQuestion.allowFreeForm && currentCustom.trim().length > 0)) :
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
                    onDragOver={(e) => canAttach && e.preventDefault()}
                    onDrop={(e) => {
                        if (canAttach && e.dataTransfer.files.length > 0) {
                            e.preventDefault();
                            e.stopPropagation();
                            addFiles(Array.from(e.dataTransfer.files));
                        }
                    }}
                    onPaste={(e) => {
                        if (canAttach && e.clipboardData.files.length > 0) {
                            e.preventDefault();
                            addFiles(Array.from(e.clipboardData.files));
                        }
                    }}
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
                                {canAttach && (
                                    <div className='AgentPendingDrawer__files'>
                                        <AttachmentChips
                                            files={files}
                                            onRemove={disabled || submitting ? undefined : (id) => {
                                                setErrorText(null);
                                                updateDraftAttachments(filesKey, (prev) => prev.filter((file) => file.id !== id));
                                            }}
                                        />
                                        <Button
                                            type='button'
                                            emphasis='quaternary'
                                            size='small'
                                            leadingIcon={<Icon glyph={<PaperclipIcon/>}/>}
                                            disabled={disabled || submitting}
                                            onClick={() => fileInputRef.current?.click()}
                                            data-testid={`agent-drawer-attach-${request.id}`}
                                        >
                                            <FormattedMessage
                                                id='agent_harness.composer.attach'
                                                defaultMessage='Attach files'
                                            />
                                        </Button>
                                        <input
                                            ref={fileInputRef}
                                            type='file'
                                            multiple={true}
                                            hidden={true}
                                            onChange={(e) => {
                                                addFiles(Array.from(e.target.files ?? []));
                                                e.target.value = '';
                                            }}
                                            data-testid={`agent-drawer-file-input-${request.id}`}
                                        />
                                    </div>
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
                                disabled={disabled || submitting || !filesReady || !hasCurrentAnswer}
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
                        <p
                            className='AgentPendingDrawer__question'
                            data-testid={`agent-request-summary-${request.id}`}
                        >
                            {plainSummary}
                        </p>
                        <ApprovalContext request={request}/>
                        {hasTechnicalDetails && (
                            <div className='AgentPendingDrawer__detailsWrap'>
                                <button
                                    type='button'
                                    className='AgentPendingDrawer__detailsToggle'
                                    aria-expanded={techDetailsOpen}
                                    onClick={() => setTechDetailsOpenByRequestId((prev) => ({
                                        ...prev,
                                        [request.id]: !prev[request.id],
                                    }))}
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
                                        className='AgentPendingDrawer__detailsWrap'
                                        data-testid={`agent-request-tech-body-${request.id}`}
                                    >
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
                                                <>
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
                                                </>
                                            );
                                        })()}
                                        {technicalArgsPreview && (
                                            <pre
                                                className='AgentPendingDrawer__command'
                                                data-testid={`agent-drawer-args-${request.id}`}
                                            >
                                                <code>{technicalArgsPreview}</code>
                                            </pre>
                                        )}
                                    </div>
                                )}
                            </div>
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
                        <div className='AgentPendingDrawer__actionsRight'>
                            {allowForThread && (
                                <AllowInChatButton
                                    key={request.id}
                                    className='AgentPendingDrawer__ghostBtn'
                                    requestId={request.id}
                                    disabled={disabled || submitting}
                                    onApprove={() => handleAction('approved', {decision: 'acceptForSession'})}
                                />
                            )}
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
                                    defaultMessage='Allow once'
                                    description='Only allow the current action, without changing access for this chat'
                                />
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AgentPendingRequestDrawer;
