// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useRef} from 'react';
import {useIntl} from 'react-intl';
import {Pressable, Text, View} from 'react-native';

import {refetchConversation} from '@agents/actions/remote/conversation';
import {regenerateResponse, stopGeneration} from '@agents/actions/remote/generation_controls';
import {
    cancelHarnessTurn,
    fetchHarnessRunDetail,
    respondHarnessRuntimeRequest,
} from '@agents/actions/remote/harness';
import {isConversationRequester} from '@agents/requester';
import {useAgentConversation} from '@agents/screens/agent_conversation/context';
import {separateAgentMessages} from '@agents/screens/agent_conversation/paragraphs';
import {useConversation} from '@agents/store/conversation_store';
import {useHarnessRunDetail, useHarnessRuntimeRequests} from '@agents/store/harness_store';
import streamingStore, {useStreamingState} from '@agents/store/streaming_store';
import {
    anyToolHasArguments,
    anyToolHasResult,
    buildRoundsFromTurns,
    deriveApprovalStageForPost,
} from '@agents/turn_content';
import {
    ToolApprovalStage,
    ToolCallStatus,
    type AgentRunStatus,
    type AgentRuntimeRequestDecisionStatus,
    type AgentTurnItem,
    type Annotation,
    type Round,
} from '@agents/types';
import {stripOpenAICitations} from '@agents/utils';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import Markdown from '@components/markdown';
import {SNACK_BAR_TYPE} from '@constants/snack_bar';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {safeParseJSON} from '@utils/helpers';
import {showSnackBar} from '@utils/snack_bar';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import CitationsList from '../citations_list';
import ControlsBar from '../controls_bar';
import ReasoningDisplay from '../reasoning_display';
import ToolApprovalSet from '../tool_approval_set';

import HarnessPostStatus from './harness_post_status';
import HarnessRuntimeRequestCard from './harness_runtime_request_card';
import HarnessTurnItems from './harness_turn_items';
import {extractHtmlArtifacts, stripHtmlArtifactFences} from './html_artifact_parser';
import HTMLRenderCard from './html_render_card';
import {SecretRequestCardList} from './secret_request_card';
import StreamingIndicator from './streaming_indicator';

import type PostModel from '@typings/database/models/servers/post';
import type {AvailableScreens} from '@typings/screens/navigation';

// Sentinel id for the in-progress streaming round; persisted rounds use turn ids.
const LIVE_ROUND_ID = 'live';
const POST_MESSAGE_ROUND_ID = 'post-message';

const ACTIVE_HARNESS_RUN_STATUSES = new Set<string>([
    'queued',
    'provisioning_environment',
    'running',
    'waiting_approval',
    'waiting_input',
]);

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => {
    return {
        container: {
            flex: 1,
            width: '100%',
        },
        roundSpacing: {
            marginTop: 8,
        },
        messageContainer: {
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'flex-start',
        },
        messageText: {
            color: theme.centerChannelColor,
            ...typography('Body', 200),
        },
        precontentContainer: {
            flexDirection: 'row',
            alignItems: 'center',
            paddingVertical: 8,
        },
        precontentText: {
            color: changeOpacity(theme.centerChannelColor, 0.6),
            fontStyle: 'italic',
            marginRight: 8,
            ...typography('Body', 100),
        },
        harnessHeader: {
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 6,
            marginBottom: 6,
        },
        harnessAiBadge: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 4,
            backgroundColor: changeOpacity(theme.buttonBg, 0.12),
        },
        harnessAiBadgeText: {
            color: theme.buttonBg,
            ...typography('Body', 25, 'SemiBold'),
        },
        harnessTag: {
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 4,
            backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        },
        harnessTagText: {
            color: changeOpacity(theme.centerChannelColor, 0.72),
            ...typography('Body', 25, 'SemiBold'),
        },
        harnessStatusPill: {
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 8,
            backgroundColor: changeOpacity(theme.awayIndicator, 0.16),
        },
        harnessStatusText: {
            color: theme.centerChannelColor,
            textTransform: 'capitalize',
            ...typography('Body', 25, 'SemiBold'),
        },
        emptyFallbackContainer: {
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            paddingVertical: 4,
        },
        emptyFallbackRetryButton: {
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 4,
            backgroundColor: changeOpacity(theme.buttonBg, 0.12),
        },
        emptyFallbackRetryButtonPressed: {
            opacity: 0.7,
        },
        emptyFallbackRetryText: {
            color: theme.buttonBg,
            ...typography('Body', 75, 'SemiBold'),
        },
    };
});

interface RoundViewProps {
    round: Round;
    turnItems?: AgentTurnItem[];
    postId: string;
    conversationId: string;
    location: AvailableScreens;
    isDM: boolean;
    approvalStage: ToolApprovalStage;
    canApprove: boolean;
    canExpand: boolean;
    showCursor: boolean;
    isReasoningLoading: boolean;
    isFirst: boolean;
    stripInlineCitations: boolean;

    // Harness posts list their tool calls in the run's steps timeline; the
    // conversation rounds carry the same calls, so settled ones are hidden
    // here. Pending calls stay so their approve/reject actions remain.
    hideSettledToolCalls: boolean;
}

// Renders one assistant round as a vertical sequence reasoning -> text -> tools,
// reproducing the true text/tool interleaving of a multi-step agent response.
const RoundView = ({
    round,
    turnItems,
    postId,
    conversationId,
    location,
    isDM,
    approvalStage,
    canApprove,
    canExpand,
    showCursor,
    isReasoningLoading,
    isFirst,
    stripInlineCitations,
    hideSettledToolCalls,
}: RoundViewProps) => {
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const toolCalls = useMemo(() => {
        if (!hideSettledToolCalls) {
            return round.toolCalls;
        }
        return round.toolCalls.filter((call) => call.status === ToolCallStatus.Pending);
    }, [hideSettledToolCalls, round.toolCalls]);

    // The server filters per-user already, so non-DMs hide tools whose
    // arguments/results were redacted for this viewer.
    const showArguments = isDM || anyToolHasArguments(toolCalls);
    const showResults = isDM || anyToolHasResult(toolCalls);
    const text = turnItems ? separateAgentMessages(round.text, turnItems) : round.text;
    const rawDisplayText = stripInlineCitations ? stripOpenAICitations(text) : text;
    const displayText = stripHtmlArtifactFences(rawDisplayText).cleanedText;

    return (
        <View style={isFirst ? undefined : styles.roundSpacing}>
            {round.reasoning.summary !== '' && (
                <ReasoningDisplay
                    reasoningSummary={round.reasoning.summary}
                    isReasoningLoading={isReasoningLoading}
                />
            )}
            {displayText !== '' && (
                <View style={styles.messageContainer}>
                    <Markdown
                        baseTextStyle={styles.messageText}
                        value={displayText}
                        theme={theme}
                        location={location}
                    />
                    {showCursor && (
                        <StreamingIndicator/>
                    )}
                </View>
            )}
            {toolCalls.length > 0 && (
                <ToolApprovalSet
                    postId={postId}
                    conversationId={conversationId}
                    toolCalls={toolCalls}
                    approvalStage={approvalStage}
                    canApprove={canApprove}
                    canExpand={canExpand}
                    showArguments={showArguments}
                    showResults={showResults}
                />
            )}
        </View>
    );
};

export interface AgentPostNewProps {
    post: PostModel;
    conversationId: string;
    currentUserId?: string;
    location: AvailableScreens;
    isDM: boolean;
    isHarnessEnabled?: boolean;
    isHarnessServerEnabled?: boolean;
}

const AgentPostNew = ({post, conversationId, currentUserId, location, isDM, isHarnessEnabled = false, isHarnessServerEnabled}: AgentPostNewProps) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const serverUrl = useServerUrl();
    const agentConversation = useAgentConversation();

    const serverHarnessEnabled = Boolean(isHarnessServerEnabled || isHarnessEnabled);
    const postProps = (post.props ?? {}) as Record<string, unknown>;
    const harnessRunId = serverHarnessEnabled ? asString(postProps.harness_run_id) : '';
    const harnessThreadId = serverHarnessEnabled ? (asString(postProps.harness_thread_id) || conversationId) : '';
    const harnessDriver = serverHarnessEnabled ? asString(postProps.harness_driver) : '';
    const harnessModel = serverHarnessEnabled ? asString(postProps.harness_model) : '';
    const harnessPersistedStatus = serverHarnessEnabled ? (asString(postProps.harness_status) as AgentRunStatus | '') : '';
    const isHarnessPost = Boolean(
        serverHarnessEnabled && (harnessRunId || asString(postProps.harness_thread_id) || harnessDriver || harnessModel || harnessPersistedStatus),
    );

    const postRequesterUserId = asString(postProps.llm_requester_user_id);
    const isHarnessNonOwner = isHarnessPost && Boolean(postRequesterUserId) && Boolean(currentUserId) && postRequesterUserId !== currentUserId;
    const isHarnessReadOnly = isHarnessPost && (isHarnessNonOwner || !isHarnessEnabled);
    const effectiveConversationId = (conversationId && !isHarnessReadOnly) ? conversationId : undefined;

    const {conversation, loading: conversationLoading, error: conversationError} = useConversation(serverUrl, effectiveConversationId);

    const streamingState = useStreamingState(serverUrl, post.id);
    const isGenerating = streamingState?.generating ?? false;
    const isPrecontent = streamingState?.precontent ?? false;
    const isReasoningLoading = streamingState?.isReasoningLoading ?? false;
    const isGenerationInProgress = isGenerating || isReasoningLoading;

    // Shared posts may reuse an existing local run ID. Never expose the
    // requester's private action details in the read-only representation.
    const readableRunId = isHarnessReadOnly ? undefined : harnessRunId || undefined;
    const harnessRunDetail = useHarnessRunDetail(serverUrl, readableRunId);
    const harnessRuntimeRequests = useHarnessRuntimeRequests(serverUrl, readableRunId);

    const fetchedRunIdRef = useRef<string | null>(null);
    useEffect(() => {
        if (!isHarnessEnabled || !harnessRunId || isHarnessNonOwner) {
            return;
        }
        if (harnessRunDetail || fetchedRunIdRef.current === harnessRunId) {
            return;
        }
        fetchedRunIdRef.current = harnessRunId;
        fetchHarnessRunDetail(serverUrl, harnessRunId);
    }, [isHarnessEnabled, harnessRunId, harnessRunDetail, isHarnessNonOwner, serverUrl]);

    const wasGeneratingRef = useRef(isGenerationInProgress);
    useEffect(() => {
        if (wasGeneratingRef.current && !isGenerationInProgress && isHarnessEnabled && harnessRunId && !isHarnessNonOwner) {
            fetchHarnessRunDetail(serverUrl, harnessRunId);
        }
        wasGeneratingRef.current = isGenerationInProgress;
    }, [isGenerationInProgress, isHarnessEnabled, harnessRunId, isHarnessNonOwner, serverUrl]);

    // Persisted rounds derived from the conversation turns (the server truth).
    const persistedRounds = useMemo(
        () => (conversation ? buildRoundsFromTurns(conversation, post.id) : []),
        [conversation, post.id],
    );

    // The in-progress round assembled from the live streaming buffers.
    const liveRound = useMemo<Round | null>(() => {
        if (!streamingState) {
            return null;
        }
        const {message, toolCalls, reasoning, annotations} = streamingState;
        if (message === '' && toolCalls.length === 0 && reasoning === '' && annotations.length === 0) {
            return null;
        }
        return {
            id: LIVE_ROUND_ID,
            text: message,
            toolCalls,
            reasoning: {summary: reasoning, signature: ''},
            annotations,
        };
    }, [streamingState]);

    // Stack the persisted prefix (prior rounds, e.g. after a tool-approval
    // continue) + snapshotted rounds + the live round for as long as streaming
    // state exists. The websocket handler drops that state in the same update
    // that delivers the post-stream refetch, so content never blinks out or
    // renders twice.
    const {renderedRounds, lastPersistedIdx} = useMemo(() => {
        const out = [...persistedRounds];
        if (streamingState) {
            out.push(...streamingState.rounds);
            if (liveRound) {
                out.push(liveRound);
            }
        }

        // Until the cached conversation holds this response's turns (e.g. the
        // stream-end event was missed or the refetch failed), render the
        // persisted post message rather than a blank body. Skipped on a cold
        // open so nothing flashes before the first fetch lands.
        const coldOpen = conversationLoading && !conversation;
        if (out.length === 0 && !isGenerationInProgress && !coldOpen && post.message !== '') {
            out.push({
                id: POST_MESSAGE_ROUND_ID,
                text: post.message,
                toolCalls: [],
                reasoning: {summary: '', signature: ''},
                annotations: [],
            });
        }
        return {renderedRounds: out, lastPersistedIdx: persistedRounds.length - 1};
    }, [isGenerationInProgress, streamingState, liveRound, persistedRounds, conversationLoading, conversation, post.message]);

    // ensureConversation never refreshes a cached entry, so a cache fetched
    // before this response's turns were persisted stays stale whenever the
    // stream-end refetch is missed (websocket down, app backgrounded). Refetch
    // once per post revision when a finished post has text but no turns.
    const staleRefetchRevisionRef = useRef<number | undefined>(undefined);
    useEffect(() => {
        // While streaming state exists the websocket handler owns the refetch.
        if (!effectiveConversationId || !conversation || conversationLoading || conversationError || streamingState) {
            return;
        }
        if (post.message === '' || persistedRounds.length > 0 || staleRefetchRevisionRef.current === post.updateAt) {
            return;
        }
        staleRefetchRevisionRef.current = post.updateAt;
        refetchConversation(serverUrl, effectiveConversationId);
    }, [conversation, conversationLoading, conversationError, streamingState, post.message, post.updateAt, persistedRounds.length, serverUrl, effectiveConversationId]);

    // The stream-end refetch is owned by the websocket handler
    // (handleAgentPostUpdate). A tool-approval `continue` resume bumps
    // continueSeq; refetch so the just-resolved prior round (now persisted
    // server-side) appears above the resumed live round.
    const continueSeq = streamingState?.continueSeq ?? 0;
    const lastContinueSeqRef = useRef(continueSeq);
    useEffect(() => {
        if (!effectiveConversationId) {
            return;
        }
        if (continueSeq > lastContinueSeqRef.current) {
            lastContinueSeqRef.current = continueSeq;
            refetchConversation(serverUrl, effectiveConversationId);
        } else if (continueSeq < lastContinueSeqRef.current) {
            // Streaming state was cleared (continueSeq reset to 0); realign the
            // ref so a later continue in a fresh stream triggers a refetch again.
            lastContinueSeqRef.current = continueSeq;
        }
    }, [serverUrl, effectiveConversationId, continueSeq]);

    const isRequester = isConversationRequester({post, conversation, currentUserId}) && (!isHarnessPost || isHarnessEnabled);
    const canApprove = isRequester;
    const canExpand = isRequester;

    // Only the post anchor (last persisted round, when it is also the last
    // rendered round) gets a real approval stage; live/snapshotted rounds always
    // render as 'done'.
    const anchorStage = conversation ? deriveApprovalStageForPost(conversation, post.id) : ToolApprovalStage.Done;
    const lastRenderedIdx = renderedRounds.length - 1;

    // Combined Sources list at the bottom, aggregated across rounds. Dedupe only
    // by non-empty url; citations without a url can't be meaningfully deduped and
    // are all kept (matches the legacy renderer + CitationsList, which key on index).
    const annotations = useMemo<Annotation[]>(() => {
        const seen = new Set<string>();
        const all: Annotation[] = [];
        for (const round of renderedRounds) {
            for (const annotation of round.annotations) {
                if (annotation.url && seen.has(annotation.url)) {
                    continue;
                }
                if (annotation.url) {
                    seen.add(annotation.url);
                }
                all.push(annotation);
            }
        }
        if (all.length === 0 && isHarnessPost && typeof postProps.annotations === 'string') {
            const parsed = safeParseJSON(postProps.annotations);
            if (Array.isArray(parsed)) {
                for (let i = 0; i < parsed.length; i++) {
                    const ann = parsed[i] as Partial<Annotation>;
                    if (!ann) {
                        continue;
                    }
                    const url = ann.url ?? '';
                    if (url && seen.has(url)) {
                        continue;
                    }
                    if (url) {
                        seen.add(url);
                    }
                    all.push({
                        type: ann.type ?? 'url_citation',
                        start_index: ann.start_index ?? 0,
                        end_index: ann.end_index ?? 0,
                        url,
                        title: ann.title ?? '',
                        cited_text: ann.cited_text,
                        index: ann.index ?? i + 1,
                    });
                }
            }
        }
        return all;
    }, [renderedRounds, isHarnessPost, postProps.annotations]);

    const harnessStepItems = useMemo<AgentTurnItem[]>(() => {
        if (!isHarnessEnabled || !harnessRunDetail?.items) {
            return [];
        }
        return harnessRunDetail.items.filter((item) => item.kind !== 'text' && item.kind !== 'reasoning');
    }, [isHarnessEnabled, harnessRunDetail?.items]);

    const hideSettledRoundToolCalls = isHarnessPost && harnessStepItems.length > 0;

    const htmlArtifacts = useMemo(() => {
        const merged: ReturnType<typeof extractHtmlArtifacts>['artifacts'] = [];
        const seen = new Set<string>();
        const pushUnique = (items: ReturnType<typeof extractHtmlArtifacts>['artifacts']) => {
            for (const item of items) {
                if (!seen.has(item.id)) {
                    seen.add(item.id);
                    merged.push(item);
                }
            }
        };

        // Extract from structured tool_calls / turn items first, then parse each
        // round and post.message independently so an unclosed streaming fence
        // cannot swallow a complete fence in another source.
        const fromStructured = extractHtmlArtifacts({
            toolCallsProp: postProps.tool_calls,
            turnItems: harnessRunDetail?.items,
        });
        pushUnique(fromStructured.artifacts);
        for (const round of renderedRounds) {
            if (round.text) {
                pushUnique(stripHtmlArtifactFences(round.text).artifacts);
            }
        }
        if (post.message) {
            pushUnique(stripHtmlArtifactFences(post.message).artifacts);
        }
        return merged;
    }, [renderedRounds, post.message, postProps.tool_calls, harnessRunDetail?.items]);

    const fallbackHarnessReasoning = useMemo(() => {
        if (!isHarnessPost) {
            return '';
        }
        const alreadyShown = renderedRounds.some((r) => r.reasoning.summary !== '');
        if (alreadyShown) {
            return '';
        }
        return asString(postProps.llm_reasoning) || asString(postProps.reasoning_summary);
    }, [isHarnessPost, renderedRounds, postProps.llm_reasoning, postProps.reasoning_summary]);

    const hasPendingHarnessRequest = harnessRuntimeRequests.some((r) => r.status === 'pending');

    const harnessEffectiveStatus = useMemo<string>(() => {
        if (!isHarnessPost) {
            return '';
        }
        if (streamingState?.stopped) {
            return 'interrupted';
        }
        if (isGenerationInProgress) {
            return hasPendingHarnessRequest ? 'waiting_approval' : 'running';
        }
        if (harnessRunDetail?.run?.status) {
            return harnessRunDetail.run.status;
        }
        return harnessPersistedStatus || 'completed';
    }, [
        isHarnessPost,
        streamingState?.stopped,
        isGenerationInProgress,
        hasPendingHarnessRequest,
        harnessRunDetail?.run?.status,
        harnessPersistedStatus,
    ]);

    // The decision can reach the request card before the run leaves its waiting state.
    const showRequestStatusInCard = hasPendingHarnessRequest || (harnessRuntimeRequests.length > 0 &&
        (harnessEffectiveStatus === 'waiting_approval' || harnessEffectiveStatus === 'waiting_input'));
    const isHarnessRunActive = isHarnessPost && ACTIVE_HARNESS_RUN_STATUSES.has(harnessEffectiveStatus);
    const harnessErrorText = asString(postProps.agent_error) || asString(harnessRunDetail?.run?.error_message);

    const noRegenProp = postProps.no_regen;
    const noRegen = noRegenProp === true || noRegenProp === 'true';
    const hasPostFiles = Boolean(post.metadata?.files && post.metadata.files.length > 0);
    const hasContent = renderedRounds.length > 0;
    const showEmptyCompletedFallback =
        isHarnessPost &&
        !isGenerationInProgress &&
        !isHarnessRunActive &&
        !isPrecontent &&
        harnessEffectiveStatus === 'completed' &&
        !renderedRounds.some((round) => round.text.trim() !== '' || round.toolCalls.length > 0 || round.reasoning.summary !== '') &&
        !post.message.trim() &&
        htmlArtifacts.length === 0 &&
        !hasPostFiles &&
        harnessStepItems.length === 0 &&
        harnessRuntimeRequests.length === 0 &&
        annotations.length === 0 &&
        !(conversationLoading && !conversation);
    const showStopButton = (isGenerationInProgress || isHarnessRunActive) && isRequester;
    const showRegenerateButton = !isGenerationInProgress && !isHarnessRunActive && isRequester && hasContent && isDM && !noRegen;
    const showCursorOnLive = isGenerating && !isPrecontent;

    const handleStop = useCallback(async () => {
        // Mark stopped first so late `next` events are ignored before the
        // server's cancel/end lands.
        streamingStore.markStopped(serverUrl, post.id);
        const {error} = isHarnessPost ?await cancelHarnessTurn(serverUrl, post.id, harnessThreadId || undefined) :await stopGeneration(serverUrl, post.id);
        if (error) {
            showSnackBar({barType: SNACK_BAR_TYPE.AGENT_STOP_ERROR});
        }
    }, [serverUrl, post.id, isHarnessPost, harnessThreadId]);

    const handleRespondHarnessRequest = useCallback(async (
        requestId: string,
        status: AgentRuntimeRequestDecisionStatus,
        response?: Record<string, unknown>,
    ): Promise<string | null> => {
        const res = await respondHarnessRuntimeRequest(serverUrl, requestId, status, response);
        if (res.error) {
            return res.error || intl.formatMessage({
                id: 'agents.harness.request.error',
                defaultMessage: 'Failed to send response.',
            });
        }
        return null;
    }, [serverUrl, intl]);

    const handleRegenerate = usePreventDoubleTap(useCallback(async () => {
        // Clear the streaming store so the new stream starts from a clean slate
        // instead of showing the previous round's data.
        streamingStore.removePost(serverUrl, post.id);
        const {error} = await regenerateResponse(serverUrl, post.id);
        if (error) {
            showSnackBar({barType: SNACK_BAR_TYPE.AGENT_REGENERATE_ERROR});
        }
    }, [serverUrl, post.id]));

    const stripInlineCitations = annotations.length > 0;

    return (
        <View style={styles.container}>
            {isHarnessPost && agentConversation && !isPrecontent && !showRequestStatusInCard && (
                <HarnessPostStatus
                    status={harnessEffectiveStatus}
                    postId={post.id}
                />
            )}
            {isHarnessPost && !agentConversation && (
                <View
                    style={styles.harnessHeader}
                    testID={`agents.harness.post_header.${post.id}`}
                >
                    <View style={styles.harnessAiBadge}>
                        <CompassIcon
                            name='creation-outline'
                            size={12}
                            color={theme.buttonBg}
                        />
                        <FormattedText
                            id='agents.harness.post.badge'
                            defaultMessage='AI'
                            style={styles.harnessAiBadgeText}
                        />
                    </View>
                    {Boolean(harnessDriver) && (
                        <View style={styles.harnessTag}>
                            <Text style={styles.harnessTagText}>{harnessDriver}</Text>
                        </View>
                    )}
                    {Boolean(harnessModel) && (
                        <View style={styles.harnessTag}>
                            <Text style={styles.harnessTagText}>{harnessModel}</Text>
                        </View>
                    )}
                    {Boolean(harnessEffectiveStatus) && harnessEffectiveStatus !== 'completed' && (
                        <View
                            style={styles.harnessStatusPill}
                            testID={`agents.harness.post_status.${post.id}`}
                        >
                            <Text style={styles.harnessStatusText}>
                                {harnessEffectiveStatus.replace(/_/g, ' ')}
                            </Text>
                        </View>
                    )}
                </View>
            )}
            {isHarnessPost && harnessEffectiveStatus === 'failed' && Boolean(harnessErrorText) && post.message.trim() !== harnessErrorText.trim() && (
                <Text
                    style={styles.precontentText}
                    testID={`agents.harness.post_error.${post.id}`}
                >
                    {harnessErrorText}
                </Text>
            )}
            {conversationError && !isGenerating && !conversationLoading && !(isHarnessPost && (post.message !== '' || htmlArtifacts.length > 0)) ? (
                <FormattedText
                    id='agents.conversation.load_error'
                    defaultMessage='Failed to load conversation data'
                    style={styles.precontentText}
                />
            ) : null}
            {Boolean(fallbackHarnessReasoning) && (
                <ReasoningDisplay
                    reasoningSummary={fallbackHarnessReasoning}
                    isReasoningLoading={false}
                />
            )}
            {isHarnessPost && harnessStepItems.length > 0 && (
                <HarnessTurnItems
                    postId={post.id}
                    items={harnessStepItems}
                    runStatus={isHarnessRunActive ? undefined : harnessEffectiveStatus}
                />
            )}
            {isHarnessPost && harnessRuntimeRequests.map((req) => (
                <HarnessRuntimeRequestCard
                    key={req.id}
                    request={req}
                    disabled={!isRequester}
                    onRespond={handleRespondHarnessRequest}
                />
            ))}
            {isHarnessPost && Boolean(harnessThreadId) && Boolean(harnessRunId) && (
                <SecretRequestCardList
                    threadId={harnessThreadId}
                    runId={harnessRunId}
                    active={isHarnessRunActive}
                    enabled={isHarnessEnabled && isRequester}
                />
            )}
            {htmlArtifacts.map((artifact) => (
                <HTMLRenderCard
                    key={artifact.id}
                    artifact={artifact}
                />
            ))}
            {renderedRounds.map((round, idx) => {
                const isLive = round.id === LIVE_ROUND_ID;
                const stage = (idx === lastPersistedIdx && idx === lastRenderedIdx) ? anchorStage : ToolApprovalStage.Done;
                return (
                    <RoundView
                        key={round.id}
                        round={round}
                        turnItems={agentConversation ? harnessRunDetail?.items : undefined}
                        postId={post.id}
                        conversationId={conversationId}
                        location={location}
                        isDM={isDM}
                        approvalStage={stage}
                        canApprove={canApprove}
                        canExpand={canExpand}
                        showCursor={isLive && showCursorOnLive}
                        isReasoningLoading={isLive && isReasoningLoading}
                        isFirst={idx === 0}
                        stripInlineCitations={stripInlineCitations}
                        hideSettledToolCalls={hideSettledRoundToolCalls}
                    />
                );
            })}
            {showEmptyCompletedFallback && (
                <View
                    style={styles.emptyFallbackContainer}
                    testID={`agents.harness.empty_fallback.${post.id}`}
                >
                    <FormattedText
                        id='agents.harness.post.empty_completed'
                        defaultMessage='The agent finished without returning a response.'
                        style={styles.precontentText}
                    />
                    {isRequester && !noRegen && (
                        <Pressable
                            accessibilityRole='button'
                            onPress={handleRegenerate}
                            style={({pressed}) => [
                                styles.emptyFallbackRetryButton,
                                pressed && styles.emptyFallbackRetryButtonPressed,
                            ]}
                            testID={`agents.harness.empty_fallback_retry.${post.id}`}
                        >
                            <FormattedText
                                id='agents.harness.post.try_again'
                                defaultMessage='Try again'
                                style={styles.emptyFallbackRetryText}
                            />
                        </Pressable>
                    )}
                </View>
            )}
            {isPrecontent && (
                <View style={styles.precontentContainer}>
                    <FormattedText
                        id='agents.generating'
                        defaultMessage='Generating response...'
                        style={styles.precontentText}
                    />
                    <StreamingIndicator/>
                </View>
            )}
            {annotations.length > 0 && (
                <CitationsList annotations={annotations}/>
            )}
            {(showStopButton || showRegenerateButton) && (
                <ControlsBar
                    postId={post.id}
                    currentUserId={currentUserId}
                    showStopButton={showStopButton}
                    showRegenerateButton={showRegenerateButton}
                    onStop={handleStop}
                    onRegenerate={handleRegenerate}
                />
            )}
        </View>
    );
};

export default AgentPostNew;
