// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act} from '@testing-library/react-native';
import React from 'react';

import {AgentConversationContext} from '@agents/screens/agent_conversation/context';
import {setFetchingThreadState} from '@store/fetching_thread_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import ThreadPostList from './thread_post_list';

import type {AgentThread} from '@agents/types';
import type PostModel from '@typings/database/models/servers/post';

jest.mock('@components/post_list', () => ({header}: {header?: React.ReactElement}) => header || null);

describe('thread loading indicator', () => {
    beforeEach(() => {
        jest.useFakeTimers({doNotFake: ['nextTick']});
        setFetchingThreadState('root', true);
    });

    afterEach(() => {
        act(() => setFetchingThreadState('root', false));
        jest.useRealTimers();
    });

    it.each([true, false])('only shows while fetching without replies (hidden root = %s)', (hidden) => {
        const rootPost = {id: 'root', props: {harness_synthetic_root: hidden}} as unknown as PostModel;
        const thread = hidden ? {root_post_id: 'root'} as AgentThread : undefined;
        const list = (posts: PostModel[]) => (
            <AgentConversationContext.Provider value={thread}>
                <ThreadPostList
                    channelLastViewedAt={0}
                    isCRTEnabled={false}
                    posts={posts}
                    rootPost={rootPost}
                    teamId='team'
                />
            </AgentConversationContext.Provider>
        );
        const {queryByTestId, rerender} = renderWithIntlAndTheme(list([]));
        act(() => jest.advanceTimersByTime(20));
        expect(queryByTestId('thread.post_list.loading')).toBeOnTheScreen();
        rerender(list([{id: 'reply'} as PostModel]));
        act(() => jest.advanceTimersByTime(20));
        expect(queryByTestId('thread.post_list.loading')).toBeNull();
    });
});
