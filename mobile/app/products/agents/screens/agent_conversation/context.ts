// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createContext, useContext} from 'react';

import type {AgentThread} from '@agents/types';

export const AgentConversationContext = createContext<AgentThread | undefined>(undefined);

export const useAgentConversation = () => useContext(AgentConversationContext);
