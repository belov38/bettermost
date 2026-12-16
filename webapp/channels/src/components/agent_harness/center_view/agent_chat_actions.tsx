// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useSelector} from 'react-redux';

import {
    ContentCopyIcon,
    DotsHorizontalIcon,
    FormatQuoteOpenIcon,
    LinkVariantIcon,
    RefreshIcon,
    TableLargeIcon,
} from '@mattermost/compass-icons/components';
import {Icon} from '@mattermost/compass-ui/components/icon';
import {IconButton} from '@mattermost/compass-ui/components/icon-button';
import {GenericModal} from '@mattermost/components';
import {WithTooltip} from '@mattermost/shared/components/tooltip';
import type {Post} from '@mattermost/types/posts';

import {Client4} from 'mattermost-redux/client';

import {getAgentPostStream, getAgentRunDetail} from 'selectors/views/agent_harness';

import {AGENT_CITE_EVENT_NAME, type AgentCiteEventDetail} from 'components/agent_harness/agent_post/highlight_cite';
import {AgentChatActionsContext} from 'components/agent_harness/agent_thread_surface_context';
import {extractHTMLArtifactsFromText} from 'components/agent_harness/deliverables/html_render_card';
import * as Menu from 'components/menu';
import Timestamp from 'components/timestamp';

import {PostTypes} from 'utils/constants';
import {getSiteURL} from 'utils/url';
import {writeTextToClipboard} from 'utils/write_text_to_clipboard';

import type {GlobalState} from 'types/store';

import {readableAnswer, tablesForClipboard} from './agent_table';

type Props = {
    threadId: string;
    ownerId: string;
    botId: string;
    channelId: string;
    rootId: string;
    team: string;
    canReply: boolean;
    canRun: boolean;
    children: React.ReactNode;
};

const MoreButton = Menu.createMenuIconButtonTrigger({size: 'small', padding: 'compact'});

function MessageActions({post, postRef, team, answer, canQuote, repeat}: {
    post: Post;
    postRef?: React.RefObject<HTMLElement | null>;
    team: string;
    answer: boolean;
    canQuote: boolean;
    repeat?: () => void;
}) {
    const {formatMessage} = useIntl();
    const [notice, setNotice] = useState('');
    useEffect(() => {
        if (!notice) {
            return undefined;
        }
        const timer = window.setTimeout(() => setNotice(''), 2400);
        return () => window.clearTimeout(timer);
    }, [notice]);

    const runId = String(post.props?.harness_run_id || '');
    const stream = useSelector((state: GlobalState) => answer && getAgentPostStream(state, post.id));
    const status = useSelector((state: GlobalState) => runId && getAgentRunDetail(state, runId)?.run?.status) || post.props?.harness_status;
    const pending = answer && Boolean((stream && stream.isStreaming) || (status && !['completed', 'interrupted', 'failed'].includes(String(status))));
    const message = (stream && stream.text) || post.message;
    const [tableCount, setTableCount] = useState(0);
    const getTables = useCallback(() => {
        return Array.from(postRef?.current?.querySelectorAll<HTMLTableElement>('.post-message__text table.markdown__table') ?? []);
    }, [postRef]);

    // The Markdown renderer already handles links, emphasis, escaped pipes and
    // code blocks. Inspect only the current answer, after streaming has stopped.
    useEffect(() => {
        setTableCount(answer && !pending && message.includes('|') ? getTables().length : 0);
    }, [answer, pending, message, getTables]);
    if (pending) {
        return null;
    }

    const text = answer ? extractHTMLArtifactsFromText(message).cleanedText : message;
    const copyLabel = answer ? formatMessage({
        id: 'agent_harness.answer.copy',
        defaultMessage: 'Copy answer',
        description: 'Copy the agent answer to the clipboard',
    }) : formatMessage({
        id: 'agent_harness.answer.copy_prompt',
        defaultMessage: 'Copy request',
        description: 'Copy the user’s task from a personal agent chat',
    });
    const quoteLabel = formatMessage({
        id: 'agent_harness.answer.quote',
        defaultMessage: 'Quote answer',
        description: 'Insert the agent answer into the draft as quoted text',
    });
    const menuLabel = formatMessage({
        id: 'agent_harness.answer.more',
        defaultMessage: 'More answer actions',
        description: 'Show the menu for this specific agent response',
    });
    const copy = async (value: string) => {
        const ok = await writeTextToClipboard(value);
        setNotice(ok ? formatMessage({
            id: 'agent_harness.answer.copied',
            defaultMessage: 'Copied',
            description: 'Feedback after successfully copying a prompt, reply or link',
        }) : formatMessage({
            id: 'agent_harness.answer.copy_failed',
            defaultMessage: 'Could not copy',
            description: 'Feedback when the system clipboard rejected a copy operation',
        }));
    };

    const actionText = () => (answer ? readableAnswer(postRef?.current, text) : text);
    const quote = () => {
        window.dispatchEvent(new CustomEvent<AgentCiteEventDetail>(AGENT_CITE_EVENT_NAME, {detail: {sourceId: post.id, quote: actionText()}}));
    };

    return (
        <div className={answer ? 'AgentChatActions' : 'AgentChatActions AgentChatActions--prompt'}>
            {text && (
                <WithTooltip title={copyLabel}>
                    <IconButton
                        size='small'
                        padding='compact'
                        icon={<Icon glyph={<ContentCopyIcon/>}/>}
                        aria-label={copyLabel}
                        onClick={() => copy(actionText())}
                    />
                </WithTooltip>
            )}
            {answer && tableCount > 0 && (
                <button
                    type='button'
                    className='AgentChatActions__copyTable'
                    onClick={() => {
                        const tables = getTables();
                        if (tables.length) {
                            copy(tablesForClipboard(tables));
                        }
                    }}
                >
                    <TableLargeIcon size={15}/>
                    <FormattedMessage
                        id='agent_harness.answer.copy_table'
                        defaultMessage='{count, plural, one {Copy table} other {Copy tables}}'
                        values={{count: tableCount}}
                        description='Copy only the rendered tables of a private agent reply as tab-separated cells for a spreadsheet'
                    />
                </button>
            )}
            {answer && canQuote && text && (
                <WithTooltip title={quoteLabel}>
                    <IconButton
                        size='small'
                        padding='compact'
                        icon={<Icon glyph={<FormatQuoteOpenIcon/>}/>}
                        aria-label={quoteLabel}
                        onClick={quote}
                    />
                </WithTooltip>
            )}
            {answer && (
                <Menu.Container
                    menuButton={{
                        id: 'agent-answer-' + post.id,
                        as: MoreButton,
                        'aria-label': menuLabel,
                        children: <Icon glyph={<DotsHorizontalIcon/>}/>,
                    }}
                    menuButtonTooltip={{text: menuLabel}}
                    menu={{id: 'agent-answer-actions-' + post.id}}
                >
                    <Menu.Item
                        leadingElement={<LinkVariantIcon size={16}/>}
                        labels={
                            <FormattedMessage
                                id='agent_harness.answer.copy_link'
                                defaultMessage='Copy link to answer'
                                description='Copy a private link to this exact agent response'
                            />
                        }
                        onClick={() => copy([getSiteURL(), team, 'pl', post.id].join('/'))}
                    />
                    {repeat && (
                        <Menu.Item
                            leadingElement={<RefreshIcon size={16}/>}
                            labels={
                                <FormattedMessage
                                    id='agent_harness.answer.repeat'
                                    defaultMessage='Regenerate'
                                    description='Repeat an original task after confirming, from the answer menu'
                                />
                            }
                            onClick={repeat}
                        />
                    )}
                </Menu.Container>
            )}
            {notice && <span role='status'>{notice}</span>}
            {answer && !notice && Boolean(post.create_at) && (
                <Timestamp
                    value={post.create_at}
                    useDate={false}
                />
            )}
        </div>
    );
}

export function AgentChatActionsProvider({threadId, ownerId, botId, channelId, rootId, team, canRun, canReply, children}: Props) {
    const {formatMessage} = useIntl();
    const [target, setTarget] = useState<Post>();
    const [sending, setSending] = useState(false);
    const [failed, setFailed] = useState(false);
    const isAnswer = useCallback((post: Post) => (
        (post.type === PostTypes.CUSTOM_LLMBOT || post.props?.type === PostTypes.CUSTOM_LLMBOT) &&
        post.channel_id === channelId && post.root_id === rootId && post.user_id === botId &&
        (post.props?.harness_thread_id || post.props?.conversation_id) === threadId
    ), [threadId, channelId, rootId, botId]);

    const actions = useMemo(() => {
        const canRepeat = (post: Post) => Boolean(
            canRun && canReply && !sending && isAnswer(post) && post.props?.harness_run_id && !post.delete_at &&
            (!post.props?.llm_requester_user_id || post.props.llm_requester_user_id === ownerId),
        );
        const repeat = (post: Post) => {
            if (canRepeat(post)) {
                setFailed(false);
                setTarget(post);
            }
        };
        return {
            isAnswer,
            canRepeat,
            repeat,
            renderActions: (post: Post, postRef?: React.RefObject<HTMLElement | null>) => {
                const answer = isAnswer(post);
                if (post.delete_at || (!answer && (post.user_id !== ownerId || !post.message))) {
                    return null;
                }
                return (
                    <MessageActions
                        post={post}
                        postRef={postRef}
                        answer={answer}
                        team={team}
                        canQuote={canReply}
                        repeat={canRepeat(post) ? () => repeat(post) : undefined}
                    />
                );
            },
        };
    }, [isAnswer, team, canRun, canReply, sending, ownerId]);

    const close = () => setTarget(undefined);
    const confirm = async () => {
        if (!target || !actions.canRepeat(target)) {
            return;
        }
        setFailed(false);
        setSending(true);
        try {
            await Client4.regenerateAgentPost(target.id);
            close();
        } catch {
            setFailed(true);
        } finally {
            setSending(false);
        }
    };

    return (
        <AgentChatActionsContext.Provider value={actions}>
            {children}
            {target && (
                <GenericModal
                    compassDesign={true}
                    onHide={close}
                    handleCancel={close}
                    autoCloseOnConfirmButton={false}
                    autoFocusConfirmButton={false}
                    handleConfirm={confirm}
                    isConfirmDisabled={!actions.canRepeat(target)}
                    isConfirmLoading={sending}
                    errorText={failed && formatMessage({
                        id: 'agent_harness.error.retry_failed',
                        defaultMessage: 'Could not restart this request. Please try again.',
                    })}
                    modalHeaderText={formatMessage({
                        id: 'agent_harness.answer.repeat_title',
                        defaultMessage: 'Regenerate this answer?',
                        description: 'Confirmation before rerunning the task associated with this answer',
                    })}
                    confirmButtonText={formatMessage({
                        id: 'agent_harness.answer.repeat',
                        defaultMessage: 'Regenerate',
                        description: 'Repeat an original task after confirming, from the answer menu',
                    })}
                >
                    <FormattedMessage
                        id='agent_harness.answer.repeat_warning'
                        defaultMessage='The agent will receive the original request and files again. This can repeat actions in connected services, including sending messages or changing data.'
                        description='Regenerating reruns a task and can repeat external actions'
                    />
                </GenericModal>
            )}
        </AgentChatActionsContext.Provider>
    );
}
