// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {render, screen} from '@testing-library/react-native';
import React from 'react';

import AgentProviderIcon from './index';

describe('AgentProviderIcon', () => {
    it.each(['codex', 'claude', 'opencode', 'antigravity'])('renders the %s logo', (driverKind) => {
        render(
            <AgentProviderIcon
                driverKind={driverKind}
                size={22}
                color='#182348'
            />,
        );

        expect(screen.getByTestId(`agent_provider_icon.${driverKind}`)).toBeOnTheScreen();
        expect(screen.queryByTestId('agent_provider_icon.fallback')).not.toBeOnTheScreen();
    });

    it.each([undefined, 'unknown-provider'])('keeps the generic icon for %s', (driverKind) => {
        render(
            <AgentProviderIcon
                driverKind={driverKind}
                size={22}
                color='#182348'
            />,
        );

        expect(screen.getByTestId('agent_provider_icon.fallback')).toBeOnTheScreen();
    });
});
