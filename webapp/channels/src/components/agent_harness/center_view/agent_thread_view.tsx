// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {useLocation, useParams} from 'react-router-dom';

import {
    AlertOutlineIcon,
    ArchiveArrowUpOutlineIcon,
    ArchiveOutlineIcon,
    CogOutlineIcon,
    DotsHorizontalIcon,
    InformationOutlineIcon,
    LinkVariantIcon,
    PencilOutlineIcon,
    RobotHappyIcon,
} from '@mattermost/compass-icons/components';
import {GenericModal} from '@mattermost/components';
import type {
    AgentDriverKind,
    AgentReasoningEffort,
    AgentRuntimeMode,
    AgentSettingsModalIntent,
    AgentSettingsModalTab,
    AgentThreadPatch,
} from '@mattermost/types/agent_harness';

import {getChannel} from 'mattermost-redux/actions/channels';
import {getPostThread} from 'mattermost-redux/actions/posts';
import {getChannel as getChannelSelector} from 'mattermost-redux/selectors/entities/channels';
import {getPost} from 'mattermost-redux/selectors/entities/posts';
import {getBool} from 'mattermost-redux/selectors/entities/preferences';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {
    archiveHarnessThread,
    cancelAgentTurn,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessThreadDetail,
    getAgentThreadRoute,
    getNewAgentThreadRoute,
    openAgentSettings,
    probeHarnessProviders,
    respondHarnessRuntimeRequest,
    startAgentTurn,
    steerAgentThread,
    unarchiveHarnessThread,
    updateHarnessThread,
} from 'actions/agent_harness';
import {selectLhsItem} from 'actions/views/lhs';
import {closeRightHandSide} from 'actions/views/rhs';
import {getSelectedPostId} from 'selectors/rhs';
import {
    areAgentProvidersLoaded,
    getAgentEnvironment,
    getAgentProviderForThread,
    getAgentProviders,
    getAgentProvidersError,
    getAgentThreadActiveRun,
    getAgentThreadActiveStreamPostId,
    getAgentThreadById,
    getAgentThreadStatus,
    getEligibleAgentProviders,
    isAgentHarnessEnabled,
    isAgentThreadRunning,
    makeGetAgentThreadPendingRequests,
} from 'selectors/views/agent_harness';

import AgentComposer, {
    getSupportedReasoningEfforts,
    resolveConcreteModel,
} from 'components/agent_harness/composer/agent_composer';
import AgentPendingRequestDrawer from 'components/agent_harness/composer/agent_pending_request_drawer';
import {
    buildComposerDraftKey,
    clearComposerDraft,
    loadComposerDraft,
    setMemoryComposerDraft,
} from 'components/agent_harness/composer/composer_drafts';
import {
    updateDraftAttachments,
    uploadAttachments,
    useDraftAttachments,
} from 'components/agent_harness/composer/upload_attachments';
import {
    getThreadRecoveryState,
} from 'components/agent_harness/provider_eligibility';
import AgentProviderIcon, {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';
import {SecretRequestCardList} from 'components/agent_harness/secrets/secret_request_card';
import {useServerConnectionStatus} from 'components/agent_harness/use_server_connection_status';
import LoadingScreen from 'components/loading_screen';
import * as Menu from 'components/menu';
import ThreadViewer from 'components/threading/thread_viewer';

import {getHistory} from 'utils/browser_history';
import {Preferences} from 'utils/constants';
import {getSiteURL} from 'utils/url';
import {writeTextToClipboard} from 'utils/write_text_to_clipboard';

import type {GlobalState} from 'types/store';
import {LhsItemType} from 'types/store/lhs';

import {AgentChatActionsProvider} from './agent_chat_actions';

import './agent_center_view.scss';

const MAX_THREAD_TITLE_RUNES = 256;

const AgentThreadView: React.FC = () => {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();
    const {team = '', threadId = ''} = useParams<{team?: string; threadId?: string}>();

    const harnessEnabled = useSelector(isAgentHarnessEnabled);
    const {isOffline: serverOffline} = useServerConnectionStatus();
    const currentUserId = useSelector(getCurrentUserId);
    const sendOnCtrlEnter = useSelector((state: GlobalState) => getBool(state, Preferences.CATEGORY_ADVANCED_SETTINGS, 'send_on_ctrl_enter'));
    const thread = useSelector((state: GlobalState) => getAgentThreadById(state, threadId));
    const providers = useSelector(getAgentProviders);
    const eligibleProviders = useSelector(getEligibleAgentProviders);
    const providersLoaded = useSelector(areAgentProvidersLoaded);
    const providersError = useSelector(getAgentProvidersError);
    const environment = useSelector(getAgentEnvironment);
    const matchedProvider = useSelector((state: GlobalState) => getAgentProviderForThread(state, thread));
    const status = useSelector((state: GlobalState) => (thread ? getAgentThreadStatus(state, thread.id) : 'idle'));
    const isRunning = useSelector((state: GlobalState) => (thread ? isAgentThreadRunning(state, thread.id) : false));
    const activeRun = useSelector((state: GlobalState) => (thread ? getAgentThreadActiveRun(state, thread.id) : undefined));
    const getPendingRequests = useMemo(() => makeGetAgentThreadPendingRequests(), []);
    const activeStreamPostId = useSelector((state: GlobalState) => (thread ? getAgentThreadActiveStreamPostId(state, thread.id) : ''));
    const pendingRequests = useSelector((state: GlobalState) => getPendingRequests(state, thread?.id || ''));
    const channel = useSelector((state: GlobalState) => (thread?.channel_id ? getChannelSelector(state, thread.channel_id) : undefined));
    const rootPost = useSelector((state: GlobalState) => (thread?.root_post_id ? getPost(state, thread.root_post_id) : undefined));
    const selectedRhsPostId = useSelector(getSelectedPostId);
    const {search} = useLocation();
    const linkedPostId = useMemo(() => new URLSearchParams(search).get('post'), [search]);
    const linkedPost = useSelector((state: GlobalState) => (linkedPostId ? getPost(state, linkedPostId) : undefined));

    const scopedDraftKey = useMemo(
        () => buildComposerDraftKey(currentUserId, threadId),
        [currentUserId, threadId],
    );
    const scopedDraftKeyRef = useRef(scopedDraftKey);
    scopedDraftKeyRef.current = scopedDraftKey;

    const [loading, setLoading] = useState(!thread);
    const [loadError, setLoadError] = useState<'not_found' | 'transient' | null>(null);
    const [activeDraftKey, setActiveDraftKey] = useState(scopedDraftKey);
    const [draft, setDraft] = useState(() => loadComposerDraft(scopedDraftKey));
    const attachments = useDraftAttachments(scopedDraftKey);

    if (activeDraftKey !== scopedDraftKey) {
        setActiveDraftKey(scopedDraftKey);
        setDraft(loadComposerDraft(scopedDraftKey));
    }
    const [savingSettings, setSavingSettings] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [steering, setSteering] = useState(false);
    const [stopRequest, setStopRequest] = useState<{runId?: string; accepted: boolean} | null>(null);
    const stopRevision = useRef(0);
    const stopping = Boolean(stopRequest);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [feedbackText, setFeedbackText] = useState<string | null>(null);
    const [pinnedPendingRequestId, setPinnedPendingRequestId] = useState<string>('');

    // Keep the active pending request pinned until it resolves so an older hydrated request never hijacks mid-answer.
    const pendingRequest = useMemo(() => {
        if (pendingRequests.length === 0) {
            return undefined;
        }
        if (pinnedPendingRequestId) {
            const pinned = pendingRequests.find((req) => req.id === pinnedPendingRequestId);
            if (pinned) {
                return pinned;
            }
        }
        return pendingRequests[0];
    }, [pendingRequests, pinnedPendingRequestId]);

    useEffect(() => {
        const nextId = pendingRequest?.id || '';
        if (nextId !== pinnedPendingRequestId) {
            setPinnedPendingRequestId(nextId);
        }
    }, [pendingRequest?.id, pinnedPendingRequestId]);

    const [editingTitle, setEditingTitle] = useState(false);
    const [savingTitle, setSavingTitle] = useState(false);
    const [titleDraft, setTitleDraft] = useState('');
    const [titleError, setTitleError] = useState<string | null>(null);
    const [showDetails, setShowDetails] = useState(false);
    const [providerSwitch, setProviderSwitch] = useState<{threadId: string; name: string; patch: AgentThreadPatch} | null>(null);
    const [confirmArchiveRunning, setConfirmArchiveRunning] = useState(false);
    const [archiveBusy, setArchiveBusy] = useState(false);
    const [copyNotice, setCopyNotice] = useState('');
    useEffect(() => {
        if (!copyNotice) {
            return undefined;
        }
        const timeout = window.setTimeout(() => setCopyNotice(''), 3000);
        return () => window.clearTimeout(timeout);
    }, [copyNotice]);

    const pendingPatchPromiseRef = useRef<Promise<{ok: boolean; patchedModel: boolean}> | null>(null);
    const titleInputRef = useRef<HTMLInputElement | null>(null);
    const titleBtnRef = useRef<HTMLButtonElement | null>(null);
    const cancelTitleEditRef = useRef(false);
    const savingTitleRef = useRef(false);
    const titleEditSessionRef = useRef(0);
    const draftRevisionRef = useRef(0);

    // Reset transient per-thread UI state when switching threads
    useEffect(() => {
        titleEditSessionRef.current += 1;
        draftRevisionRef.current += 1;
        setErrorText(null);
        setFeedbackText(null);
        setEditingTitle(false);
        setSavingTitle(false);
        setTitleError(null);
        cancelTitleEditRef.current = false;
        savingTitleRef.current = false;
        pendingPatchPromiseRef.current = null;
        setShowDetails(false);
        setProviderSwitch(null);
        setCopyNotice('');
        setConfirmArchiveRunning(false);
        stopRevision.current += 1;
        setStopRequest(null);
    }, [threadId]);

    const handleDraftChange = useCallback((next: string) => {
        draftRevisionRef.current += 1;
        setDraft(next);
        setMemoryComposerDraft(scopedDraftKey, next);
    }, [scopedDraftKey]);

    // Clear channel active highlight in LHS while viewing an agent thread
    useEffect(() => {
        if (harnessEnabled && threadId) {
            dispatch(selectLhsItem(LhsItemType.None));
        }
    }, [dispatch, harnessEnabled, threadId]);

    // Close RHS if it is displaying the same thread we opened in center view
    useEffect(() => {
        if (thread?.root_post_id && selectedRhsPostId === thread.root_post_id) {
            dispatch(closeRightHandSide());
        }
    }, [dispatch, thread?.root_post_id, selectedRhsPostId]);

    // Cold-load thread detail, backing channel, and root post with stale-request guard
    useEffect(() => {
        if (!harnessEnabled || !threadId) {
            return undefined;
        }
        let cancelled = false;
        setLoadError(null);
        if (!thread) {
            setLoading(true);
        }

        const load = async () => {
            dispatch(fetchHarnessProviders());
            dispatch(fetchHarnessEnvironment());

            const detailRes = await dispatch(fetchHarnessThreadDetail(threadId));
            if (cancelled) {
                return;
            }
            if (detailRes.error) {
                const statusCode = (detailRes.error as {status_code?: number})?.status_code;
                setLoadError(statusCode === 404 || statusCode === 403 ? 'not_found' : 'transient');
                setLoading(false);
                return;
            }
            const loadedThread = detailRes.data?.thread;
            if (loadedThread?.channel_id) {
                await dispatch(getChannel(loadedThread.channel_id));
            }
            if (cancelled) {
                return;
            }
            if (loadedThread?.root_post_id) {
                await dispatch(getPostThread(loadedThread.root_post_id));
            }
            if (!cancelled) {
                setLoading(false);
            }
        };

        load();
        return () => {
            cancelled = true;
        };
    }, [dispatch, harnessEnabled, threadId]);

    // A successful stop request is not proof the task stopped. WebSocket updates
    // normally settle it. Recover a missed update with bounded reads, never a
    // second cancellation (another task may already be running).
    useEffect(() => {
        if (!stopRequest) {
            return undefined;
        }
        if (!isRunning || (stopRequest.runId && activeRun?.id && stopRequest.runId !== activeRun.id)) {
            stopRevision.current += 1;
            setStopRequest(null);
            return undefined;
        }
        if (!stopRequest.accepted) {
            return undefined;
        }

        let checking = false;
        const checkStatus = async () => {
            if (checking) {
                return;
            }
            checking = true;
            try {
                await dispatch(fetchHarnessThreadDetail(threadId));
            } finally {
                checking = false;
            }
        };
        const timers = [750, 2500, 6000].map((delay) => window.setTimeout(checkStatus, delay));
        timers.push(window.setTimeout(() => {
            setStopRequest(null);
            setErrorText(formatMessage({
                id: 'agent_harness.thread_controls.stop_unconfirmed',
                defaultMessage: 'Could not confirm that the task stopped. Check the task status before trying again.',
            }));
        }, 10000));
        return () => timers.forEach((timer) => window.clearTimeout(timer));
    }, [activeRun?.id, dispatch, formatMessage, isRunning, stopRequest, threadId]);

    const patchThread = useCallback(async (patch: AgentThreadPatch): Promise<boolean> => {
        if (!thread) {
            return false;
        }
        setSavingSettings(true);
        setErrorText(null);
        const task = (async (): Promise<{ok: boolean; patchedModel: boolean}> => {
            const res = await dispatch(updateHarnessThread(thread.id, patch));
            if (res.error) {
                setErrorText(
                    (res.error as {message?: string})?.message ||
                    formatMessage({
                        id: 'agent_harness.thread_controls.update_error',
                        defaultMessage: 'Failed to update thread settings.',
                    }),
                );
                return {ok: false, patchedModel: false};
            }
            return {ok: true, patchedModel: patch.model !== undefined};
        })();
        pendingPatchPromiseRef.current = task;
        const result = await task;
        if (pendingPatchPromiseRef.current === task) {
            pendingPatchPromiseRef.current = null;
        }
        setSavingSettings(false);
        return result.ok;
    }, [dispatch, thread, formatMessage]);

    const handleProviderChange = useCallback((next: {driverKind: AgentDriverKind; providerInstanceId: string}) => {
        if (!thread) {
            return;
        }
        const currentProviderId = thread.provider_instance_id || matchedProvider?.id || '';
        if (next.driverKind === thread.driver_kind && (!next.providerInstanceId || next.providerInstanceId === currentProviderId)) {
            return;
        }
        const matched = (next.providerInstanceId ? providers.find((p) => p.id === next.providerInstanceId) : undefined) ??
            providers.find((p) => p.driver_kind === next.driverKind);
        const resolvedModel = resolveConcreteModel(matched, '');
        const patch: AgentThreadPatch = {
            driver_kind: next.driverKind,
            provider_instance_id: next.providerInstanceId,
            model: resolvedModel.id,
            reasoning_effort: '',
        };
        const modes = matched?.capabilities?.runtime_modes;
        if (modes && modes.length > 0 && thread.runtime_mode && !modes.includes(thread.runtime_mode)) {
            patch.runtime_mode = modes.includes('approval-required') ? 'approval-required' : modes[0];
        }
        if (thread.interaction_mode === 'plan') {
            patch.interaction_mode = 'default';
        }
        if (patch.runtime_mode && patch.runtime_mode !== 'approval-required') {
            setProviderSwitch({
                threadId: thread.id,
                name: matched?.display_name || getAgentDriverDisplayName(next.driverKind),
                patch,
            });
            return;
        }
        patchThread(patch);
    }, [providers, matchedProvider, thread, patchThread]);

    const handleModelChange = useCallback((model: string) => {
        if (!thread) {
            return;
        }
        const patch: AgentThreadPatch = {model};
        if (thread.reasoning_effort) {
            const supported = getSupportedReasoningEfforts(thread.driver_kind, matchedProvider, model);
            if (!supported.includes(thread.reasoning_effort)) {
                patch.reasoning_effort = '';
            }
        }
        patchThread(patch);
    }, [matchedProvider, thread, patchThread]);

    const handleReasoningEffortChange = useCallback((effort: AgentReasoningEffort) => {
        patchThread({reasoning_effort: effort});
    }, [patchThread]);

    const handleRuntimeModeChange = useCallback((mode: AgentRuntimeMode) => {
        patchThread({runtime_mode: mode});
    }, [patchThread]);

    const handleRespondPendingRequest = useCallback(async (
        requestId: string,
        nextStatus: 'approved' | 'rejected' | 'answered',
        response?: Record<string, unknown>,
    ): Promise<string | null> => {
        const res = await dispatch(respondHarnessRuntimeRequest(requestId, nextStatus, response));
        if (res.error) {
            const errObj = res.error as {message?: string; status_code?: number; statusCode?: number};
            const statusCode = errObj.status_code ?? errObj.statusCode;
            const errMsg = errObj.message || '';
            const isAlreadyClosed = statusCode === 409 ||
                statusCode === 404 ||
                statusCode === 410 ||
                (/already|not pending|resolved|closed|not found/i).test(errMsg);
            if (isAlreadyClosed && threadId) {
                await dispatch(fetchHarnessThreadDetail(threadId));
                return null;
            }
            return errMsg || formatMessage({
                id: 'agent_harness.request.error',
                defaultMessage: 'Failed to send response.',
            });
        }
        return null;
    }, [dispatch, formatMessage, threadId]);

    const handleAddFiles = useCallback((files: File[]) => {
        return uploadAttachments(scopedDraftKey, files, async () => thread?.channel_id || '', formatMessage({
            id: 'agent_harness.composer.upload_failed',
            defaultMessage: 'Upload failed',
        }));
    }, [scopedDraftKey, thread?.channel_id, formatMessage]);

    const handleRemoveAttachment = useCallback((id: string) => {
        updateDraftAttachments(scopedDraftKey, (prev) => prev.filter((item) => item.id !== id));
    }, [scopedDraftKey]);

    const recovery = useMemo(
        () => getThreadRecoveryState(environment, providers, thread, providersLoaded, providersError),
        [environment, providers, thread, providersLoaded, providersError],
    );

    // A suspended managed workspace is not reported as offline by
    // getThreadRecoveryState: the server wakes it transparently on send.
    const sendRecoveryBlocked = recovery.blocked;

    const handleSend = useCallback(async () => {
        if (!thread?.channel_id || !thread?.root_post_id || serverOffline || sendRecoveryBlocked) {
            return;
        }
        const message = draft.trim();
        const readyFileIds = attachments.flatMap((file) => (file.fileId && !file.error && !file.uploading ? [file.fileId] : []));
        if (readyFileIds.length !== attachments.length) {
            return;
        }
        if (!message && readyFileIds.length === 0) {
            return;
        }

        // Capture draft key, revision, and submitted file IDs BEFORE the first await so edits
        // or new attachments added during pre-send thread settings patches are never erased.
        const submitDraftKey = scopedDraftKey;
        const submittedRevision = draftRevisionRef.current;
        const submittedFileIds = new Set(readyFileIds);

        setSubmitting(true);
        setErrorText(null);
        setFeedbackText(null);

        // Ensure any in-flight provider/model/mode patch succeeds before sending; abort and keep draft on failure.
        let patchedModelInFlight = false;
        const inFlightPatch = pendingPatchPromiseRef.current;
        if (inFlightPatch) {
            const patchOutcome = await inFlightPatch;
            if (!patchOutcome.ok) {
                setSubmitting(false);
                return;
            }
            patchedModelInFlight = patchOutcome.patchedModel;
        }

        // Persist concrete resolved model (for legacy threads with model === '' and a populated catalog)
        // and revert any legacy plan-mode thread to default execution before sending.
        const preSendPatch: AgentThreadPatch = {};
        if (thread.interaction_mode === 'plan') {
            preSendPatch.interaction_mode = 'default';
        }
        if (!thread.model && !patchedModelInFlight) {
            const resolvedModel = resolveConcreteModel(matchedProvider, '');
            if (resolvedModel.id) {
                preSendPatch.model = resolvedModel.id;
            }
        }
        if (!isRunning && Object.keys(preSendPatch).length > 0) {
            const patchRes = await dispatch(updateHarnessThread(thread.id, preSendPatch));
            if (patchRes.error) {
                setSubmitting(false);
                setErrorText(
                    (patchRes.error as {message?: string})?.message ||
                    formatMessage({
                        id: 'agent_harness.thread_controls.update_error',
                        defaultMessage: 'Failed to update thread settings.',
                    }),
                );
                dispatch(fetchHarnessProviders());
                return;
            }
        }

        const res = await dispatch(startAgentTurn(thread.id, {
            prompt: message,
            file_ids: readyFileIds.length > 0 ? readyFileIds : undefined,
            ...(isRunning ? {queue: true, interaction_mode: preSendPatch.interaction_mode} : {}),
        }));
        setSubmitting(false);
        if (res.error) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.composer.send_error',
                    defaultMessage: 'Failed to send message. Your draft has been preserved.',
                }),
            );
            dispatch(fetchHarnessProviders());
            return;
        }

        const isSameDraftRevision = scopedDraftKeyRef.current === submitDraftKey && draftRevisionRef.current === submittedRevision;
        if (isSameDraftRevision) {
            clearComposerDraft(submitDraftKey);
            setDraft('');
        }
        if (submittedFileIds.size > 0) {
            updateDraftAttachments(submitDraftKey, (prev) => prev.filter((item) => !item.fileId || !submittedFileIds.has(item.fileId)));
        }
        dispatch(getPostThread(thread.root_post_id));
    }, [thread, matchedProvider, serverOffline, sendRecoveryBlocked, isRunning, draft, attachments, scopedDraftKey, dispatch, formatMessage]);

    const handleSteer = useCallback(async () => {
        if (!thread || serverOffline) {
            return;
        }
        const message = draft.trim();
        if (!message) {
            return;
        }
        const submitDraftKey = scopedDraftKey;
        const submittedRevision = draftRevisionRef.current;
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
        if (scopedDraftKeyRef.current === submitDraftKey && draftRevisionRef.current === submittedRevision) {
            clearComposerDraft(submitDraftKey);
            setDraft('');
        }
        setFeedbackText(formatMessage({
            id: 'agent_harness.center_view.steer_sent',
            defaultMessage: 'Instruction sent to current run.',
        }));
        dispatch(getPostThread(thread.root_post_id));
    }, [thread, serverOffline, draft, scopedDraftKey, dispatch, formatMessage]);

    const handleStop = useCallback(async () => {
        if (!thread || stopping || !isRunning) {
            return;
        }
        const revision = ++stopRevision.current;
        const runId = activeRun?.id;
        setStopRequest({runId, accepted: false});
        setErrorText(null);
        const targetPostId = activeStreamPostId || activeRun?.response_post_id || '';

        // The thread-wide stop also cancels queued messages, so use it only when the reply is unknown.
        const res = await dispatch(cancelAgentTurn(targetPostId, targetPostId ? undefined : thread.id));
        if (revision !== stopRevision.current) {
            return;
        }
        if (res.error || !res.data) {
            setStopRequest(null);
            setErrorText(formatMessage({
                id: 'agent_harness.thread_controls.stop_error',
                defaultMessage: 'Failed to stop active run.',
            }));
            return;
        }
        setStopRequest({runId, accepted: true});
    }, [thread, stopping, isRunning, activeStreamPostId, activeRun?.id, activeRun?.response_post_id, dispatch, formatMessage]);

    const handleArchive = useCallback(async () => {
        if (!thread) {
            return;
        }
        if (isRunning && !confirmArchiveRunning) {
            setConfirmArchiveRunning(true);
            return;
        }
        setArchiveBusy(true);
        setConfirmArchiveRunning(false);
        setErrorText(null);
        const res = await dispatch(archiveHarnessThread(thread.id));
        setArchiveBusy(false);
        if (res.error) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.sidebar.archive_error',
                    defaultMessage: 'Failed to archive agent thread.',
                }),
            );
        }
    }, [thread, isRunning, confirmArchiveRunning, dispatch, formatMessage]);

    const handleUnarchive = useCallback(async () => {
        if (!thread) {
            return;
        }
        setArchiveBusy(true);
        setErrorText(null);
        const res = await dispatch(unarchiveHarnessThread(thread.id));
        setArchiveBusy(false);
        if (res.error) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.thread_controls.unarchive_error',
                    defaultMessage: 'Failed to unarchive thread.',
                }),
            );
        }
    }, [thread, dispatch, formatMessage]);

    const handleOpenSettingsModal = useCallback((options?: {
        tab?: AgentSettingsModalTab;
        providerInstanceId?: string;
        intent?: AgentSettingsModalIntent;
    }) => {
        dispatch(openAgentSettings({
            section: options?.tab ?? 'providers',
            focusProviderId: options?.providerInstanceId,
            intent: options?.intent,
        }));
    }, [dispatch]);

    const handleCopyLink = useCallback(async () => {
        if (!thread || !team) {
            return;
        }
        const url = `${getSiteURL()}${getAgentThreadRoute(team, thread.id)}`;
        const target = scopedDraftKeyRef.current;
        const copied = await writeTextToClipboard(url);
        if (scopedDraftKeyRef.current === target) {
            setCopyNotice(copied ? formatMessage({
                id: 'agent_harness.center_view.copied_link',
                defaultMessage: 'Link copied',
            }) : formatMessage({
                id: 'agent_harness.center_view.copy_failed',
                defaultMessage: 'Could not copy the chat link',
                description: 'Shown when the clipboard is unavailable for copying a private agent chat link',
            }));
        }
    }, [thread, team, formatMessage]);

    const handleStartTitleEdit = () => {
        if (!thread || editingTitle) {
            return;
        }
        titleEditSessionRef.current += 1;
        cancelTitleEditRef.current = false;
        savingTitleRef.current = false;
        setTitleError(null);
        setTitleDraft(thread.title || '');
        setEditingTitle(true);
        setTimeout(() => {
            const input = titleInputRef.current;
            if (input) {
                input.focus();
                input.select();
            }
        }, 0);
    };

    const commitTitleEdit = async (source: 'enter' | 'blur') => {
        if (!thread || savingTitleRef.current) {
            return;
        }
        const sessionId = titleEditSessionRef.current;
        const targetThreadId = thread.id;
        const nextTitle = titleDraft.trim();
        if (!nextTitle || nextTitle === (thread.title || '')) {
            setTitleError(null);
            setEditingTitle(false);
            if (source === 'enter') {
                setTimeout(() => {
                    if (titleEditSessionRef.current === sessionId) {
                        titleBtnRef.current?.focus();
                    }
                }, 0);
            }
            return;
        }
        if (Array.from(nextTitle).length > MAX_THREAD_TITLE_RUNES) {
            setTitleError(formatMessage({
                id: 'agent_harness.rename.too_long',
                defaultMessage: 'Thread title must be 256 characters or fewer.',
            }));
            return;
        }
        savingTitleRef.current = true;
        setSavingTitle(true);
        setTitleError(null);
        const res = await dispatch(updateHarnessThread(targetThreadId, {title: nextTitle}));
        if (titleEditSessionRef.current !== sessionId) {
            return;
        }
        savingTitleRef.current = false;
        setSavingTitle(false);
        if (res.error) {
            setTitleError(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.rename.error',
                    defaultMessage: 'Failed to rename thread.',
                }),
            );
            return;
        }
        setTitleError(null);
        setEditingTitle(false);
        if (source === 'enter') {
            setTimeout(() => {
                if (titleEditSessionRef.current === sessionId) {
                    titleBtnRef.current?.focus();
                }
            }, 0);
        }
    };

    const handleSaveTitle = (e: React.FormEvent) => {
        e.preventDefault();
        commitTitleEdit('enter');
    };

    const handleRetryLoad = () => {
        if (!threadId) {
            return;
        }
        setLoadError(null);
        setLoading(true);
        dispatch(fetchHarnessThreadDetail(threadId)).then((res) => {
            if (res.error) {
                const statusCode = (res.error as {status_code?: number})?.status_code;
                setLoadError(statusCode === 404 || statusCode === 403 ? 'not_found' : 'transient');
            }
            setLoading(false);
        });
    };

    const isArchived = Boolean(thread && thread.archived_at > 0);
    const channelIsArchived = Boolean(channel && channel.delete_at > 0);
    const isSyntheticRoot = Boolean((rootPost?.props as Record<string, unknown> | undefined)?.harness_synthetic_root === true);
    const supportsSteer = matchedProvider?.capabilities?.supports_steer === true;

    const statusBadge = useMemo(() => {
        if (!thread) {
            return null;
        }
        if (isArchived) {
            return {
                kind: 'archived',
                label: formatMessage({id: 'agent_harness.thread_controls.archived', defaultMessage: 'Archived'}),
            };
        }
        if (status === 'waiting_approval') {
            return {
                kind: 'approval',
                label: formatMessage({id: 'agent_harness.status.needs_approval', defaultMessage: 'Needs approval'}),
            };
        }
        if (status === 'waiting_input') {
            return {
                kind: 'approval',
                label: formatMessage({id: 'agent_harness.status.needs_input', defaultMessage: 'Needs input'}),
            };
        }
        if (status === 'running') {
            const runState = activeRun?.status;
            if (runState === 'queued') {
                return {
                    kind: 'running',
                    label: formatMessage({id: 'agent_harness.status.queued', defaultMessage: 'Queued'}),
                };
            }
            if (runState === 'provisioning_environment') {
                return {
                    kind: 'running',
                    label: formatMessage({id: 'agent_harness.status.provisioning', defaultMessage: 'Waking runner...'}),
                };
            }
            return {
                kind: 'running',
                label: formatMessage({id: 'agent_harness.status.running', defaultMessage: 'Working'}),
            };
        }
        if (status === 'error') {
            return {
                kind: 'error',
                label: formatMessage({id: 'agent_harness.status.error', defaultMessage: 'Error'}),
            };
        }
        return null;
    }, [thread, isArchived, status, activeRun?.status, formatMessage]);

    if (!harnessEnabled) {
        return (
            <div
                className='AgentCenterView'
                data-testid='agent-thread-view-disabled'
            >
                <div className='AgentCenterView__emptyState'>
                    <h2>
                        <FormattedMessage
                            id='agent_harness.center_view.disabled_title'
                            defaultMessage='Agents are disabled for this workspace'
                        />
                    </h2>
                    <p>
                        <FormattedMessage
                            id='agent_harness.center_view.disabled_desc'
                            defaultMessage='Enable Agent Harness in System Console to use private AI agent threads.'
                        />
                    </p>
                </div>
            </div>
        );
    }

    if (loading && !thread) {
        return (
            <div
                className='AgentCenterView'
                data-testid='agent-thread-view-loading'
            >
                <LoadingScreen
                    style={{
                        display: 'grid',
                        placeContent: 'center',
                        flex: 1,
                    }}
                />
            </div>
        );
    }

    if (!thread || loadError === 'not_found') {
        return (
            <div
                className='AgentCenterView'
                data-testid='agent-thread-view-unavailable'
            >
                <div className='AgentCenterView__emptyState'>
                    <RobotHappyIcon size={36}/>
                    <h2>
                        <FormattedMessage
                            id='agent_harness.center_view.unavailable_title'
                            defaultMessage='Thread unavailable'
                        />
                    </h2>
                    <p>
                        <FormattedMessage
                            id='agent_harness.center_view.unavailable_desc'
                            defaultMessage='This agent thread may have been deleted or belongs to another account.'
                        />
                    </p>
                    <div className='AgentCenterView__emptyActions'>
                        {loadError === 'transient' && (
                            <button
                                type='button'
                                className='btn btn-tertiary'
                                onClick={handleRetryLoad}
                            >
                                <FormattedMessage
                                    id='agent_harness.center_view.retry'
                                    defaultMessage='Retry'
                                />
                            </button>
                        )}
                        <button
                            type='button'
                            className='btn btn-primary'
                            onClick={() => getHistory().push(getNewAgentThreadRoute(team))}
                        >
                            <FormattedMessage
                                id='agent_harness.center_view.start_new'
                                defaultMessage='Start new thread'
                            />
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    const composerBanner = (() => {
        if (serverOffline) {
            return (
                <div
                    className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'
                    role='status'
                    aria-live='polite'
                    data-testid='agent-center-server-offline-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.server_disconnected'
                            defaultMessage='Connection lost, reconnecting…'
                        />
                    </span>
                </div>
            );
        }
        if (!recovery.kind) {
            return null;
        }
        const providerName = matchedProvider?.display_name || getAgentDriverDisplayName(thread.driver_kind);
        const targetProviderId = matchedProvider?.id || thread.provider_instance_id;

        if (recovery.kind === 'workspace_offline') {
            return (
                <div
                    className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'
                    data-testid='agent-center-runner-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.workspace_disconnected'
                            defaultMessage='Your workspace is disconnected.'
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => handleOpenSettingsModal({tab: 'workspace'})}
                    >
                        <FormattedMessage
                            id='agent_harness.workspace.open'
                            defaultMessage='Open workspace'
                        />
                    </button>
                </div>
            );
        }

        if (recovery.kind === 'providers_loading') {
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='agent-center-providers-loading-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.providers.checking_announcement'
                            defaultMessage='Checking providers…'
                        />
                    </span>
                </div>
            );
        }

        if (recovery.kind === 'providers_error') {
            return (
                <div
                    className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'
                    data-testid='agent-center-providers-error-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.providers.load_failed'
                            defaultMessage='Couldn’t load workspace providers.'
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => dispatch(fetchHarnessProviders())}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.retry'
                            defaultMessage='Retry'
                        />
                    </button>
                </div>
            );
        }

        if (recovery.kind === 'unauthenticated') {
            const authMethods = recovery.provider?.capabilities?.auth_methods ?? [];
            const isApiKeyOnly =
                authMethods.includes('api_key') &&
                !authMethods.includes('device_code') &&
                !authMethods.includes('browser_callback');
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='agent-center-unauth-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        {isApiKeyOnly ? (
                            <FormattedMessage
                                id='agent_harness.center_view.connect_api_key_to_continue'
                                defaultMessage='Connect {provider} to continue this thread.'
                                values={{provider: providerName}}
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.center_view.sign_in_to_continue'
                                defaultMessage='Sign in to {provider} to continue this thread.'
                                values={{provider: providerName}}
                            />
                        )}
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => handleOpenSettingsModal({
                            tab: 'providers',
                            providerInstanceId: targetProviderId,
                            intent: 'connect',
                        })}
                    >
                        {isApiKeyOnly ? (
                            <FormattedMessage
                                id='agent_harness.provider_action.add_api_key'
                                defaultMessage='Add API key'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.provider_action.sign_in'
                                defaultMessage='Sign in'
                            />
                        )}
                    </button>
                </div>
            );
        }

        if (recovery.kind === 'no_models') {
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='agent-center-nomodels-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.opencode_no_models'
                            defaultMessage='{provider} has no connected models for this thread.'
                            values={{provider: providerName}}
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => handleOpenSettingsModal({
                            tab: 'providers',
                            providerInstanceId: targetProviderId,
                            intent: 'connect',
                        })}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.configure_connection'
                            defaultMessage='Configure connection'
                        />
                    </button>
                </div>
            );
        }

        if (recovery.kind === 'installing') {
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='agent-center-installing-banner'
                >
                    <span
                        className='AgentCenterView__bannerText'
                        role='status'
                        aria-live='polite'
                        aria-atomic='true'
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.provider_installing'
                            defaultMessage='{provider} is installing in this workspace…'
                            values={{provider: providerName}}
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => handleOpenSettingsModal({
                            tab: 'providers',
                            providerInstanceId: targetProviderId,
                            intent: 'details',
                        })}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.view_provider_settings'
                            defaultMessage='View provider settings'
                        />
                    </button>
                </div>
            );
        }

        if (recovery.kind === 'unknown') {
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='agent-center-unknown-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.verify_failed'
                            defaultMessage='We couldn’t verify {provider} for this thread.'
                            values={{provider: providerName}}
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => {
                            dispatch(probeHarnessProviders());
                            handleOpenSettingsModal({
                                tab: 'providers',
                                providerInstanceId: targetProviderId,
                                intent: 'details',
                            });
                        }}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.check_connection'
                            defaultMessage='Check connection'
                        />
                    </button>
                </div>
            );
        }

        return (
            <div
                className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'
                data-testid='agent-center-unavailable-banner'
            >
                <span className='AgentCenterView__bannerText'>
                    <FormattedMessage
                        id='agent_harness.center_view.provider_unavailable'
                        defaultMessage='{provider} is unavailable in this workspace.'
                        values={{provider: providerName}}
                    />
                </span>
                <button
                    type='button'
                    className='AgentCenterView__bannerBtn'
                    onClick={() => handleOpenSettingsModal({
                        tab: 'providers',
                        providerInstanceId: targetProviderId,
                        intent: 'details',
                    })}
                >
                    <FormattedMessage
                        id='agent_harness.center_view.view_provider_settings'
                        defaultMessage='View provider settings'
                    />
                </button>
            </div>
        );
    })();

    const sendBlocked = serverOffline || (!isRunning && sendRecoveryBlocked);
    const sendBlockedReason = (() => {
        if (serverOffline) {
            return formatMessage({
                id: 'agent_harness.center_view.server_disconnected',
                defaultMessage: 'Connection lost, reconnecting…',
            });
        }
        if (!isRunning && sendRecoveryBlocked) {
            const providerName = matchedProvider?.display_name || getAgentDriverDisplayName(thread.driver_kind);
            switch (recovery.kind) {
            case 'workspace_offline':
                return formatMessage({
                    id: 'agent_harness.center_view.workspace_disconnected',
                    defaultMessage: 'Your workspace is disconnected.',
                });
            case 'providers_loading':
                return formatMessage({
                    id: 'agent_harness.providers.checking_announcement',
                    defaultMessage: 'Checking providers…',
                });
            case 'providers_error':
                return formatMessage({
                    id: 'agent_harness.providers.load_failed',
                    defaultMessage: 'Couldn’t load workspace providers.',
                });
            case 'unauthenticated': {
                const authMethods = recovery.provider?.capabilities?.auth_methods ?? [];
                const isApiKeyOnly =
                    authMethods.includes('api_key') &&
                    !authMethods.includes('device_code') &&
                    !authMethods.includes('browser_callback');
                if (isApiKeyOnly) {
                    return formatMessage({
                        id: 'agent_harness.center_view.connect_api_key_to_continue',
                        defaultMessage: 'Connect {provider} to continue this thread.',
                    }, {provider: providerName});
                }
                return formatMessage({
                    id: 'agent_harness.center_view.sign_in_to_continue',
                    defaultMessage: 'Sign in to {provider} to continue this thread.',
                }, {provider: providerName});
            }
            case 'no_models':
                return formatMessage({
                    id: 'agent_harness.center_view.opencode_no_models',
                    defaultMessage: '{provider} has no connected models for this thread.',
                }, {provider: providerName});
            case 'installing':
                return formatMessage({
                    id: 'agent_harness.center_view.provider_installing',
                    defaultMessage: '{provider} is installing in this workspace…',
                }, {provider: providerName});
            case 'unknown':
                return formatMessage({
                    id: 'agent_harness.center_view.verify_failed',
                    defaultMessage: 'We couldn’t verify {provider} for this thread.',
                }, {provider: providerName});
            default:
                return formatMessage({
                    id: 'agent_harness.center_view.provider_unavailable',
                    defaultMessage: '{provider} is unavailable in this workspace.',
                }, {provider: providerName});
            }
        }
        return undefined;
    })();

    const pendingRequestDrawer = pendingRequest ? (
        <AgentPendingRequestDrawer
            key={pendingRequest.id}
            request={pendingRequest}
            pendingCount={pendingRequests.length}
            disabled={stopping || isArchived || channelIsArchived || serverOffline}
            uploadChannelId={thread.channel_id}
            onRespond={handleRespondPendingRequest}
        />
    ) : null;

    const idleEnterHint = sendOnCtrlEnter ? (
        <FormattedMessage
            id='agent_harness.center_view.ctrl_enter_hint'
            defaultMessage='Cmd/Ctrl+Enter to send'
        />
    ) : (
        <FormattedMessage
            id='agent_harness.center_view.enter_hint'
            defaultMessage='Enter to send · Shift+Enter for new line'
        />
    );

    let footerContent: React.ReactNode;
    if (isArchived) {
        footerContent = (
            <div
                className='AgentCenterView__archivedFooter'
                data-testid='agent-center-archived-footer'
            >
                <div>
                    <div className='AgentCenterView__archivedTitle'>
                        <FormattedMessage
                            id='agent_harness.center_view.archived_title'
                            defaultMessage='This agent thread is archived'
                        />
                    </div>
                    <div className='AgentCenterView__archivedDesc'>
                        <FormattedMessage
                            id='agent_harness.center_view.archived_desc'
                            defaultMessage='History stays readable. Unarchive to continue working in this folder.'
                        />
                    </div>
                </div>
                <button
                    type='button'
                    className='btn btn-primary btn-sm'
                    disabled={archiveBusy}
                    onClick={handleUnarchive}
                    data-testid='agent-center-unarchive-btn'
                >
                    <FormattedMessage
                        id='agent_harness.thread_controls.unarchive'
                        defaultMessage='Unarchive'
                    />
                </button>
            </div>
        );
    } else if (channelIsArchived) {
        footerContent = (
            <div className='AgentCenterView__archivedFooter'>
                <div className='AgentCenterView__archivedDesc'>
                    <FormattedMessage
                        id='agent_harness.center_view.channel_archived'
                        defaultMessage='The underlying channel is archived. New messages cannot be posted.'
                    />
                </div>
            </div>
        );
    } else {
        footerContent = (
            <AgentComposer
                value={draft}
                onChange={handleDraftChange}
                draftKey={scopedDraftKey}
                providers={eligibleProviders}
                currentProvider={matchedProvider ?? null}
                driverKind={thread.driver_kind}
                providerInstanceId={thread.provider_instance_id}
                model={thread.model || ''}
                reasoningEffort={thread.reasoning_effort || ''}
                runtimeMode={thread.runtime_mode || 'full-access'}
                onProviderChange={handleProviderChange}
                onManageProviders={() => handleOpenSettingsModal({tab: 'providers'})}
                onModelChange={handleModelChange}
                onReasoningEffortChange={handleReasoningEffortChange}
                onRuntimeModeChange={handleRuntimeModeChange}
                sendBlocked={sendBlocked}
                sendBlockedReason={sendBlockedReason}
                settingsLocked={isRunning}
                settingsBusy={savingSettings}
                isRunning={isRunning}
                isStopping={stopping}
                isSubmitting={submitting}
                isSteering={steering}
                supportsSteer={supportsSteer}
                onSubmit={handleSend}
                onSteer={handleSteer}
                onQueue={handleSend}
                onStop={handleStop}
                attachments={attachments}
                onAddFiles={handleAddFiles}
                onRemoveAttachment={handleRemoveAttachment}
                pendingRequestDrawer={pendingRequestDrawer}
                banner={composerBanner}
                errorText={errorText}
                feedbackText={feedbackText}
                sendOnCtrlEnter={sendOnCtrlEnter}
                allowEmptyWithAttachments={true}
                footnoteLeft={
                    <FormattedMessage
                        id='agent_harness.center_view.private_footnote'
                        defaultMessage='Private thread · Only you and the agent'
                    />
                }
                footnoteRight={
                    isRunning ? (
                        <FormattedMessage
                            id='agent_harness.center_view.running_footnote'
                            defaultMessage='Stop targets current run only'
                        />
                    ) : idleEnterHint
                }
            />
        );
    }

    const composerFooter = (
        <div className='AgentCenterView__composerDock'>
            {!isArchived && !channelIsArchived && (
                <SecretRequestCardList
                    key={thread.id}
                    threadId={thread.id}
                    active={isRunning}
                />
            )}
            {footerContent}
        </div>
    );

    const displayTitle = thread.title || formatMessage({
        id: 'agent_harness.sidebar.untitled',
        defaultMessage: 'Untitled thread',
    });

    const agentName = matchedProvider?.display_name || getAgentDriverDisplayName(thread.driver_kind);
    const chatModel = resolveConcreteModel(matchedProvider, thread.model || '').displayName;
    const identity = chatModel && chatModel !== agentName ? [agentName, chatModel].join(' · ') : agentName;
    const detailsLabel = formatMessage({
        id: 'agent_harness.center_view.details',
        defaultMessage: 'Chat details',
        description: 'Opens the agent, model, working folder and usage for this conversation',
    });
    const closeDetails = () => setShowDetails(false);
    const cancelSwitch = () => setProviderSwitch(null);

    return (
        <div
            className='AgentCenterView'
            data-testid={`agent-thread-view-${thread.id}`}
        >
            <header className='AgentCenterView__header'>
                <div className='AgentCenterView__headerLeft'>
                    <span className='AgentCenterView__botBadge'>
                        <AgentProviderIcon
                            driverKind={thread.driver_kind}
                            size={17}
                        />
                    </span>
                    <div className='AgentCenterView__heading'>
                        {editingTitle ? (
                            <div className='AgentCenterView__titleEditWrap'>
                                <form
                                    className='AgentCenterView__titleForm'
                                    onSubmit={handleSaveTitle}
                                >
                                    <input
                                        ref={titleInputRef}
                                        type='text'
                                        className={`AgentCenterView__titleInput${titleError ? ' AgentCenterView__titleInput--error' : ''}`}
                                        value={titleDraft}
                                        readOnly={savingTitle}
                                        placeholder={formatMessage({
                                            id: 'agent_harness.sidebar.untitled',
                                            defaultMessage: 'Untitled thread',
                                        })}
                                        onChange={(e) => {
                                            if (savingTitleRef.current) {
                                                return;
                                            }
                                            setTitleDraft(e.target.value);
                                            if (titleError) {
                                                setTitleError(null);
                                            }
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.nativeEvent.isComposing || e.keyCode === 229) {
                                                return;
                                            }
                                            if (e.key === 'Escape') {
                                                e.preventDefault();
                                                const cancelSessionId = titleEditSessionRef.current + 1;
                                                titleEditSessionRef.current = cancelSessionId;
                                                cancelTitleEditRef.current = true;
                                                savingTitleRef.current = false;
                                                setSavingTitle(false);
                                                setTitleError(null);
                                                setEditingTitle(false);
                                                setTimeout(() => {
                                                    if (titleEditSessionRef.current === cancelSessionId) {
                                                        titleBtnRef.current?.focus();
                                                    }
                                                }, 0);
                                            } else if (e.key === 'Enter') {
                                                e.preventDefault();
                                                commitTitleEdit('enter');
                                            }
                                        }}
                                        onBlur={() => {
                                            if (cancelTitleEditRef.current || savingTitleRef.current) {
                                                cancelTitleEditRef.current = false;
                                                return;
                                            }
                                            commitTitleEdit('blur');
                                        }}
                                        aria-label={formatMessage({
                                            id: 'agent_harness.center_view.rename_input',
                                            defaultMessage: 'Thread title',
                                        })}
                                        aria-invalid={Boolean(titleError)}
                                        data-testid='agent-center-title-input'
                                    />
                                </form>
                                {titleError && (
                                    <span
                                        className='AgentCenterView__titleError'
                                        role='alert'
                                        data-testid='agent-center-title-error'
                                    >
                                        {titleError}
                                    </span>
                                )}
                            </div>
                        ) : (
                            <button
                                ref={titleBtnRef}
                                type='button'
                                className='AgentCenterView__titleBtn'
                                onClick={handleStartTitleEdit}
                                title={formatMessage({
                                    id: 'agent_harness.center_view.rename_tooltip',
                                    defaultMessage: 'Click to rename thread',
                                })}
                                data-testid='agent-center-title-btn'
                            >
                                <span className='AgentCenterView__titleText'>{displayTitle}</span>
                                <PencilOutlineIcon
                                    size={14}
                                    className='AgentCenterView__titleEditIcon'
                                />
                            </button>
                        )}
                        {!editingTitle && (
                            <span
                                className='AgentCenterView__identity'
                                title={identity}
                                data-testid='agent-center-identity'
                            >
                                {identity}
                            </span>
                        )}
                    </div>
                </div>

                <div className='AgentCenterView__headerRight'>
                    {copyNotice && (
                        <span
                            className='AgentCenterView__copyNotice'
                            role='status'
                        >
                            {copyNotice}
                        </span>
                    )}
                    {statusBadge && (
                        <span
                            className={`AgentCenterView__statusPill AgentCenterView__statusPill--${statusBadge.kind}`}
                            role='status'
                            data-testid='agent-center-status-pill'
                        >
                            {statusBadge.kind === 'approval' && <AlertOutlineIcon size={13}/>}
                            {statusBadge.label}
                        </span>
                    )}

                    <Menu.Container
                        menuButton={{
                            id: 'agentCenterMore',
                            dataTestId: 'agent-center-more-btn',
                            class: 'AgentCenterView__iconBtn',
                            'aria-label': formatMessage({
                                id: 'agent_harness.center_view.more_actions',
                                defaultMessage: 'More thread actions',
                            }),
                            children: <DotsHorizontalIcon size={18}/>,
                        }}
                        menu={{id: 'agentCenterMenu'}}
                    >
                        <Menu.Item
                            leadingElement={<PencilOutlineIcon size={17}/>}
                            labels={
                                <FormattedMessage
                                    id='agent_harness.center_view.rename'
                                    defaultMessage='Rename chat'
                                    description='Start inline editing of the current private agent conversation title'
                                />
                            }
                            onClick={handleStartTitleEdit}
                        />
                        <Menu.Item
                            leadingElement={<LinkVariantIcon size={17}/>}
                            labels={
                                <FormattedMessage
                                    id='agent_harness.center_view.copy_link'
                                    defaultMessage='Copy thread link'
                                />
                            }
                            onClick={handleCopyLink}
                        />
                        <Menu.Item
                            leadingElement={<InformationOutlineIcon size={17}/>}
                            labels={<span>{detailsLabel}</span>}
                            onClick={() => setShowDetails(true)}
                        />
                        <Menu.Item
                            leadingElement={<CogOutlineIcon size={17}/>}
                            labels={
                                <FormattedMessage
                                    id='agent_harness.center_view.agent_settings'
                                    defaultMessage='Agent settings'
                                />
                            }
                            onClick={() => handleOpenSettingsModal({tab: 'providers'})}
                        />
                        <Menu.Separator/>
                        <Menu.Item
                            leadingElement={isArchived ? <ArchiveArrowUpOutlineIcon size={17}/> : <ArchiveOutlineIcon size={17}/>}
                            disabled={archiveBusy}
                            labels={isArchived ? (
                                <FormattedMessage
                                    id='agent_harness.sidebar.unarchive'
                                    defaultMessage='Unarchive thread'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.sidebar.archive'
                                    defaultMessage='Archive thread'
                                />
                            )}
                            onClick={isArchived ? handleUnarchive : handleArchive}
                        />
                    </Menu.Container>
                </div>
            </header>

            {showDetails && (
                <GenericModal
                    compassDesign={true}
                    modalHeaderText={detailsLabel}
                    handleConfirm={closeDetails}
                    onHide={closeDetails}
                    confirmButtonText={formatMessage({
                        id: 'agent_harness.composer.done',
                        defaultMessage: 'Done',
                        description: 'Close the settings for one agent conversation',
                    })}
                >
                    <div className='AgentCenterView__details'>
                        <strong>{displayTitle}</strong>
                        <p>{identity}</p>
                        {thread.cwd && (
                            <>
                                <strong>
                                    <FormattedMessage
                                        id='agent_harness.center_view.workspace_readonly'
                                        defaultMessage='Workspace (read-only)'
                                    />
                                </strong>
                                <p><code>{thread.cwd}</code></p>
                            </>
                        )}
                        {thread.token_usage && (
                            <>
                                <strong>
                                    <FormattedMessage
                                        id='agent_harness.center_view.usage'
                                        defaultMessage='Tokens used'
                                        description='Token usage in conversation details'
                                    />
                                </strong>
                                <p>
                                    <FormattedMessage
                                        id='agent_harness.center_view.usage_totals'
                                        defaultMessage='Input {input, number} · Output {output, number}'
                                        description='Input and output token counts for this chat, shown in details'
                                        values={{
                                            input: thread.token_usage.input_tokens || 0,
                                            output: thread.token_usage.output_tokens || 0,
                                        }}
                                    />
                                </p>
                            </>
                        )}
                    </div>
                </GenericModal>
            )}

            {providerSwitch?.threadId === thread.id && !isRunning && !isArchived && (
                <GenericModal
                    compassDesign={true}
                    onHide={cancelSwitch}
                    handleCancel={cancelSwitch}
                    autoFocusConfirmButton={false}
                    autoCloseOnConfirmButton={false}
                    modalHeaderText={formatMessage({
                        id: 'agent_harness.center_view.switch_title',
                        defaultMessage: 'Switch agents and change access?',
                        description: 'Confirmation before switching to an agent that cannot use the current access level',
                    })}
                    confirmButtonText={formatMessage({
                        id: 'agent_harness.center_view.switch_confirm',
                        defaultMessage: 'Switch and allow',
                        description: 'Switch agent and authorize autonomous actions in the current chat',
                    })}
                    handleConfirm={() => {
                        cancelSwitch();
                        patchThread(providerSwitch.patch);
                    }}
                >
                    <FormattedMessage
                        id='agent_harness.center_view.switch_warning'
                        defaultMessage='{agent} does not support the current access level. It may change data in connected services without your confirmation.'
                        description='Explain why changing the agent account may also give it autonomous access'
                        values={{agent: providerSwitch.name}}
                    />
                </GenericModal>
            )}

            {confirmArchiveRunning && (
                <div
                    className='AgentCenterView__archiveConfirm'
                    role='alertdialog'
                    data-testid='agent-center-archive-confirm'
                >
                    <span>
                        <FormattedMessage
                            id='agent_harness.center_view.archive_running_warning'
                            defaultMessage='Archiving this thread will stop the active run. Continue?'
                        />
                    </span>
                    <div className='AgentCenterView__archiveConfirmActions'>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-xs'
                            onClick={() => setConfirmArchiveRunning(false)}
                        >
                            <FormattedMessage
                                id='agent_harness.composer.cancel'
                                defaultMessage='Cancel'
                            />
                        </button>
                        <button
                            type='button'
                            className='btn btn-danger btn-xs'
                            onClick={handleArchive}
                            data-testid='agent-center-archive-confirm-btn'
                        >
                            <FormattedMessage
                                id='agent_harness.center_view.archive_and_stop'
                                defaultMessage='Archive & stop'
                            />
                        </button>
                    </div>
                </div>
            )}

            <div className='AgentCenterView__body'>
                {thread.root_post_id && rootPost && channel ? (
                    <AgentChatActionsProvider
                        key={thread.id}
                        threadId={thread.id}
                        ownerId={thread.owner_user_id}
                        botId={thread.bot_user_id}
                        channelId={thread.channel_id}
                        rootId={thread.root_post_id}
                        canReply={thread.owner_user_id === currentUserId && !isArchived && !channelIsArchived}
                        canRun={thread.owner_user_id === currentUserId && !isArchived && !channelIsArchived && !isRunning && !savingSettings && !submitting && !serverOffline && !sendRecoveryBlocked}
                        team={team}
                    >
                        <ThreadViewer
                            rootPostId={thread.root_post_id}
                            isThreadView={true}
                            surface='agent_center'
                            hideRoot={isSyntheticRoot}
                            highlightedPostId={linkedPost && !linkedPost.delete_at && linkedPost.channel_id === channel.id &&
                            (linkedPost.root_id === rootPost.id || (linkedPost.id === rootPost.id && !isSyntheticRoot)) ? linkedPost.id : ''}
                            selectedPostFocusedAt={0}
                            footer={composerFooter}
                        />
                    </AgentChatActionsProvider>
                ) : (
                    <>
                        <div className='AgentCenterView__emptyState'>
                            <LoadingScreen
                                style={{
                                    display: 'grid',
                                    placeContent: 'center',
                                    flex: 1,
                                }}
                            />
                        </div>
                        {composerFooter}
                    </>
                )}
            </div>
        </div>
    );
};

export default AgentThreadView;
