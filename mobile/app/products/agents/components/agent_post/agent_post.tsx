// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import AgentPostLegacy from './agent_post_legacy';
import AgentPostNew from './agent_post_new';

import type PostModel from '@typings/database/models/servers/post';
import type {AvailableScreens} from '@typings/screens/navigation';

export interface AgentPostProps {
    post: PostModel;
    currentUserId?: string;
    location: AvailableScreens;
    isDM: boolean;
    isHarnessEnabled?: boolean;
    isHarnessServerEnabled?: boolean;
}

// Posts carrying a conversation_id render with the new conversation-entity
// pipeline (plugin >= 2.0); when EnableAgentHarness is enabled, posts carrying
// harness metadata also route through AgentPostNew. Everything else falls back
// to the legacy renderer.
const AgentPost = (props: AgentPostProps) => {
    const postProps = props.post.props as Record<string, unknown> | undefined;
    const rawConversationId = postProps?.conversation_id;
    const conversationId = typeof rawConversationId === 'string' && rawConversationId !== '' ? rawConversationId : undefined;
    const harnessThreadId = typeof postProps?.harness_thread_id === 'string' && postProps.harness_thread_id !== '' ? postProps.harness_thread_id : undefined;
    const harnessRunId = typeof postProps?.harness_run_id === 'string' && postProps.harness_run_id !== '' ? postProps.harness_run_id : undefined;

    const serverHarnessEnabled = Boolean(props.isHarnessServerEnabled || props.isHarnessEnabled);
    if (conversationId || (serverHarnessEnabled && (harnessThreadId || harnessRunId))) {
        return (
            <AgentPostNew
                {...props}
                conversationId={conversationId ?? harnessThreadId ?? ''}
                isHarnessEnabled={props.isHarnessEnabled}
                isHarnessServerEnabled={serverHarnessEnabled}
            />
        );
    }

    return <AgentPostLegacy {...props}/>;
};

export default AgentPost;
