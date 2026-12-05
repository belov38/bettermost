// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {withDatabase, withObservables} from '@nozbe/watermelondb/react';

import {observeIsAgentHarnessEnabled} from '@agents/queries/harness';

import AgentEnvironmentScreen from './agent_environment';

import type {WithDatabaseArgs} from '@typings/database/database';

const enhanced = withObservables([], ({database}: WithDatabaseArgs) => ({
    isHarnessEnabled: observeIsAgentHarnessEnabled(database),
}));

export default withDatabase(enhanced(AgentEnvironmentScreen));
