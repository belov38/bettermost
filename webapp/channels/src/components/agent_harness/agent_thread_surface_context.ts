// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {Post} from '@mattermost/types/posts';

export type AgentThreadSurfaceContextValue = {
    hideExecutionControls: boolean;
    dockPendingRequests: boolean;
    minimalPostChrome: boolean;
};

export const AgentThreadSurfaceContext = React.createContext<AgentThreadSurfaceContextValue>({
    hideExecutionControls: false,
    dockPendingRequests: false,
    minimalPostChrome: false,
});

export type AgentChatActions = {
    isAnswer: (post: Post) => boolean;
    canRepeat: (post: Post) => boolean;
    repeat: (post: Post) => void;
    renderActions: (post: Post, postRef?: React.RefObject<HTMLElement | null>) => React.ReactNode;
};

// Only a verified personal agent chat provides these actions. Ordinary channel
// messages, shared bot mentions and search results retain their own menus.
export const AgentChatActionsContext = React.createContext<AgentChatActions | null>(null);
