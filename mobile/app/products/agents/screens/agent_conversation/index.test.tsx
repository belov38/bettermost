// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent} from '@testing-library/react-native';
import React from 'react';
import {Text} from 'react-native';

import {goToAgentEnvironment} from '@agents/screens/navigation';
import {bottomSheet, dismissBottomSheet} from '@screens/navigation';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import {useAgentConversation} from './context';

import AgentConversationScreen from './index';

import type {AgentThread} from '@agents/types';

jest.mock('@screens/navigation', () => ({bottomSheet: jest.fn(), dismissBottomSheet: jest.fn()}));
jest.mock('@agents/screens/navigation', () => ({goToAgentEnvironment: jest.fn(), goToAgentThreadsList: jest.fn()}));

function Child() {
    return <Text>{useAgentConversation()?.id}</Text>;
}

it('shows a single agent identity and exposes settings from the conversation menu', async () => {
    const thread = {id: 'thread-id', title: 'A dashboard', driver_kind: 'codex', model: 'model-1'} as AgentThread;
    const back = jest.fn();
    const {getByText, getByLabelText} = renderWithIntlAndTheme(
        <AgentConversationScreen
            thread={thread}
            onBack={back}
        >
            <Child/>
        </AgentConversationScreen>,
    );
    expect(getByText('A dashboard')).toBeOnTheScreen();
    expect(getByText('Codex · model-1')).toBeOnTheScreen();
    expect(getByText('thread-id')).toBeOnTheScreen();
    fireEvent.press(getByLabelText('Back'));
    expect(back).toHaveBeenCalledTimes(1);
    fireEvent.press(getByLabelText('Chat options'));
    const [renderSheet] = jest.mocked(bottomSheet).mock.calls[0];
    const sheet = renderWithIntlAndTheme(<>{renderSheet()}</>);
    await act(async () => {
        fireEvent.press(sheet.getByText('Agent settings'));
    });
    expect(dismissBottomSheet).toHaveBeenCalledTimes(1);
    expect(goToAgentEnvironment).toHaveBeenCalledTimes(1);
});
