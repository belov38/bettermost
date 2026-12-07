// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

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
