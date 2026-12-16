// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {defineMessages} from 'react-intl';

import type {AgentProviderInstance, AgentRuntimeMode} from '@agents/types';

export const modeLabels = defineMessages({
    'approval-required': {id: 'agents.access.confirm', defaultMessage: 'Ask first'},
    'auto-accept-edits': {id: 'agents.access.edits', defaultMessage: 'Allow edits'},
    auto: {id: 'agents.access.auto', defaultMessage: 'Automatic'},
    'full-access': {id: 'agents.access.autonomous', defaultMessage: 'Autonomous'},
    default: {id: 'agents.access.default', defaultMessage: 'Organization default'},
    unavailable: {id: 'agents.access.unavailable', defaultMessage: 'Choose permissions'},
});

export const modeDescriptions = defineMessages({
    'approval-required': {id: 'agents.access.confirm_description', defaultMessage: 'The agent asks for permission before certain actions. Which actions depend on the connected service.'},
    'auto-accept-edits': {id: 'agents.access.edits_description', defaultMessage: 'The agent can edit files without asking you first.'},
    auto: {id: 'agents.access.auto_description', defaultMessage: 'The agent decides when to ask for approval.'},
    'full-access': {id: 'agents.access.autonomous_description', defaultMessage: 'The agent can act without asking for approval.'},
    default: {id: 'agents.access.default_description', defaultMessage: 'Your organization sets the permissions. The agent may act without asking for approval.'},
    autonomousOnly: {id: 'agents.access.autonomous_only', defaultMessage: 'This agent only works without approval. Choose “Autonomous” if you want to allow that.'},
    unsupported: {id: 'agents.access.unsupported', defaultMessage: 'This agent offers no compatible permission settings. Check with your administrator.'},
    unavailable: {id: 'agents.access.unavailable_description', defaultMessage: 'These permissions are not available. Select a supported mode to continue.'},
});

const knownModes: AgentRuntimeMode[] = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'];

export function getAgentAccess(provider?: AgentProviderInstance, requested?: string) {
    const capabilities = provider?.capabilities?.runtime_modes;
    const modes = knownModes.filter((mode) => capabilities?.includes(mode));

    // Older servers do not publish a default. The server fallback is full access.
    // Do not substitute a different mode when a draft or server setting is unsupported.
    const selected = requested || (capabilities?.length ? 'full-access' : undefined);
    const mode = knownModes.find((value) => value === selected);
    const unavailable = Boolean(selected && (!mode || (capabilities?.length && !modes.includes(mode))));
    const label = unavailable ? 'unavailable' : mode || 'default';
    let hint = modeDescriptions[label];
    if (unavailable && modes.length === 1 && modes[0] === 'full-access') {
        hint = modeDescriptions.autonomousOnly;
    } else if (unavailable && !modes.length) {
        hint = modeDescriptions.unsupported;
    }
    return {mode, modes, unavailable, label, hint} as const;
}
