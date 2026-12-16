// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent} from '@testing-library/react-native';
import React from 'react';
import {Alert} from 'react-native';

import {ActionType} from '@constants';
import DatabaseManager from '@database/manager';
import {renderWithEverything} from '@test/intl-test-helper';
import TestHelper from '@test/test_helper';

import HarnessThreadRow from './harness_thread_row';

import type {AgentThread} from '@agents/types';

jest.mock('react-native-gesture-handler/ReanimatedSwipeable', () => {
    return function MockSwipeable({children, renderRightActions}: {children: React.ReactNode; renderRightActions: () => React.ReactNode}) {
        return (
            <>
                {children}
                {renderRightActions()}
            </>
        );
    };
});

const serverUrl = 'https://agent-rows.example.org';
const thread: AgentThread = {
    id: 'thread',
    driver_kind: 'codex',
    title: 'Sales report',
    root_post_id: 'root',
    channel_id: 'channel',
    environment_id: 'environment',
    owner_user_id: 'owner',
    bot_user_id: 'bot',
    title_source: 'auto',
    create_at: 100,
    update_at: 200,
    archived_at: 0,
    delete_at: 0,
};

describe('HarnessThreadRow', () => {
    beforeEach(async () => {
        await DatabaseManager.init([serverUrl]);
    });

    afterEach(async () => {
        await DatabaseManager.destroyServerDatabase(serverUrl);
    });

    it('should show the newest local non-deleted reply and fall back to the root after a deletion', async () => {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const posts = [
            TestHelper.fakePost({id: 'root', message: 'Summarize sales', create_at: 100}),
            TestHelper.fakePost({id: 'reply', root_id: 'root', message: 'Latest\nreport', create_at: 200}),
            TestHelper.fakePost({id: 'deleted', root_id: 'root', message: 'Removed', create_at: 300, delete_at: 400}),
        ];
        await operator.handlePosts({
            actionType: ActionType.POSTS.RECEIVED_NEW,
            order: posts.map((post) => post.id),
            posts,
            prepareRecordsOnly: false,
        });
        const {findByText, queryByText} = renderWithEverything(
            <HarnessThreadRow
                thread={thread}
                onOpen={jest.fn()}
                onArchive={jest.fn()}
            />,
            {database},
        );

        expect(await findByText('Codex · Latest report')).toBeOnTheScreen();
        expect(queryByText(/Removed/)).toBeNull();

        await act(async () => {
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_NEW,
                order: ['reply'],
                posts: [{...posts[1], delete_at: 500, update_at: 500}],
                prepareRecordsOnly: false,
            });
        });
        expect(await findByText('Codex · Summarize sales')).toBeOnTheScreen();
    });

    it('should prioritize a pending action over the preview and separate opening from archiving', () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const onOpen = jest.fn();
        const onArchive = jest.fn();
        const {getByText, getByTestId} = renderWithEverything(
            <HarnessThreadRow
                thread={thread}
                status='waiting_approval'
                onOpen={onOpen}
                onArchive={onArchive}
            />,
            {database},
        );

        expect(getByText('Codex · Approval required')).toBeOnTheScreen();
        const row = getByTestId('agent_threads_list.harness_thread.thread');
        fireEvent.press(row);
        expect(onOpen).toHaveBeenCalledWith(thread);
        expect(onArchive).not.toHaveBeenCalled();

        const alert = jest.spyOn(Alert, 'alert');
        fireEvent(row, 'accessibilityAction', {nativeEvent: {actionName: 'archive'}});
        expect(onArchive).not.toHaveBeenCalled();
        expect(alert.mock.calls[0][0]).toEqual('Stop the task and archive this chat?');
        alert.mock.calls[0][2]?.find((button) => button.style === 'destructive')?.onPress?.();
        alert.mockRestore();
        expect(onArchive).toHaveBeenCalledWith(thread);
    });

    it('should offer Restore for an archived thread', () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        const archived = {...thread, archived_at: 500, update_at: yesterday.getTime()};
        const onArchive = jest.fn();
        const {getByTestId, getByText} = renderWithEverything(
            <HarnessThreadRow
                thread={archived}
                onOpen={jest.fn()}
                onArchive={onArchive}
            />,
            {database},
        );

        expect(getByText('Yesterday')).toBeOnTheScreen();
        expect(getByTestId('agent_threads_list.harness_thread.thread')).toHaveProp('accessibilityActions', [{name: 'archive', label: 'Restore'}]);
        fireEvent.press(getByTestId('agent_threads_list.archive.thread'));
        expect(onArchive).toHaveBeenCalledWith(archived);
    });
});
