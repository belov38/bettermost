// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type ComponentProps} from 'react';

import {AgentConversationContext} from '@agents/screens/agent_conversation/context';
import PhoneCallCustomMessage from '@calls/components/phone_call_custom_message';
import UnrevealedBurnOnReadPost from '@components/post_list/post/burn_on_read/unrevealed';
import SystemHeader from '@components/system_header';
import {Screens} from '@constants';
import {PostTypes} from '@constants/post';
import NetworkManager from '@managers/network_manager';
import PerformanceMetricsManager from '@managers/performance_metrics_manager';
import {getPostById} from '@queries/servers/post';
import * as navigation from '@screens/navigation';
import {fireEvent, renderWithEverything, waitFor} from '@test/intl-test-helper';
import TestHelper from '@test/test_helper';

import Avatar from './avatar';
import Body from './body';
import Header from './header';
import Post from './post';

import type {AgentThread} from '@agents/types';
import type {Database} from '@nozbe/watermelondb';
import type PostModel from '@typings/database/models/servers/post';

jest.mock('@managers/performance_metrics_manager');
jest.mock('@calls/components/phone_call_custom_message', () => jest.fn(() => null));
jest.mock('@components/post_list/post/burn_on_read/unrevealed');
jest.mock('@components/system_header', () => jest.fn());
jest.mock('./avatar', () => jest.fn());
jest.mock('./body', () => jest.fn());
jest.mock('./header', () => jest.fn());

describe('performance metrics', () => {
    let database: Database;
    let post: PostModel;

    function getBaseProps(): ComponentProps<typeof Post> {
        return {
            appsEnabled: false,
            mmBlocksEnabled: false,
            canDelete: false,
            customEmojiNames: [],
            filesInfo: [],
            isRedactionVerified: true,
            redactionRequiredEpoch: 0,
            hasReactions: false,
            hasReplies: false,
            highlightReplyBar: false,
            isEphemeral: false,
            isPostAddChannelMember: false,
            isChannelWriteDenied: false,
            commentCount: 0,
            location: Screens.CHANNEL,
            post,
            isLastPost: true,
            isChannelAutotranslated: false,
        };
    }

    const serverUrl = 'http://www.someserverurl.com';
    beforeEach(async () => {
        const client = await NetworkManager.createClient(serverUrl);
        expect(client).toBeTruthy();
        database = (await TestHelper.setupServerDatabase(serverUrl)).database;
        post = (await getPostById(database, TestHelper.basicPost!.id))!;
    });

    afterEach(async () => {
        await TestHelper.tearDown();
        NetworkManager.invalidateClient(serverUrl);
    });

    it('do not call the performance metrics if it is not the last post', async () => {
        const props = getBaseProps();
        props.isLastPost = false;
        renderWithEverything(<Post {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(PerformanceMetricsManager.finishLoad).not.toHaveBeenCalled();
            expect(PerformanceMetricsManager.endMetric).not.toHaveBeenCalled();
        });
    });
    it('on channel', async () => {
        const props = getBaseProps();
        renderWithEverything(<Post {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(PerformanceMetricsManager.finishLoad).toHaveBeenCalledWith('CHANNEL', serverUrl);
            expect(PerformanceMetricsManager.endMetric).toHaveBeenCalledWith('mobile_channel_switch', serverUrl);
        });
    });
    it('on thread', async () => {
        const props = getBaseProps();
        props.location = Screens.THREAD;
        renderWithEverything(<Post {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(PerformanceMetricsManager.finishLoad).toHaveBeenCalledWith('THREAD', serverUrl);
            expect(PerformanceMetricsManager.endMetric).toHaveBeenCalledWith('mobile_channel_switch', serverUrl);
        });
    });

    it('only presents the bot reply as an agent answer inside its conversation', async () => {
        const thread = {root_post_id: 'root', channel_id: 'dm', bot_user_id: 'bot'} as AgentThread;
        const answer = TestHelper.fakePostModel({
            id: 'answer', channelId: 'dm', rootId: 'root', type: 'custom_llmbot', userId: 'bot', deleteAt: 0,
        });
        const props = {...getBaseProps(), post: answer, testID: 'post', location: Screens.THREAD};
        const navigate = jest.spyOn(navigation, 'navigateToScreen').mockReturnValue(true);
        try {
            const {getByTestId, queryByTestId, rerender} = renderWithEverything(
                <AgentConversationContext.Provider value={thread}>
                    <Post {...props}/>
                </AgentConversationContext.Provider>,
                {database, serverUrl},
            );
            expect(getByTestId('agent_conversation.answer.answer')).toBeOnTheScreen();
            fireEvent(getByTestId('post.answer'), 'longPress');
            await waitFor(() => expect(navigate).toHaveBeenCalledWith(Screens.POST_OPTIONS, expect.objectContaining({
                postId: 'answer',
                fromAgentConversation: true,
            })));
            rerender(<Post {...props}/>);
            expect(queryByTestId('agent_conversation.answer.answer')).toBeNull();
            expect(getByTestId('post.answer')).toBeOnTheScreen();
        } finally {
            navigate.mockRestore();
        }
    });

    it('should render the phone call card for a phone call post', async () => {
        const props = getBaseProps();
        props.post = TestHelper.fakePostModel({
            type: PostTypes.CUSTOM_CALLS,
            props: {call_type: 'phone', phone_number: '+15551234567'},
        });

        renderWithEverything(<Post {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(PhoneCallCustomMessage).toHaveBeenCalled();
        });
    });

    it('should render unrevealed post correctly', async () => {
        const props = getBaseProps();
        props.post = TestHelper.fakePostModel({
            type: PostTypes.BURN_ON_READ,
            props: {
                expire_at: Date.now() + 1000000,
            },
        });

        renderWithEverything(<Post {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(UnrevealedBurnOnReadPost).toHaveBeenCalled();
        });
    });

    it('own BoR post should show as revealed even without metadata', async () => {
        const currentUser = TestHelper.fakeUserModel();
        const props = {
            ...getBaseProps(),
            currentUser,
        };
        props.post = TestHelper.fakePostModel({
            type: PostTypes.BURN_ON_READ,
            userId: currentUser.id,
            props: {
                expire_at: Date.now() + 1000000,
            },
        });

        renderWithEverything(<Post {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(Body).toHaveBeenCalled();
        });
        expect(UnrevealedBurnOnReadPost).not.toHaveBeenCalled();
    });
});

describe('ephemeral post header', () => {
    let database: Database;

    function getBaseProps(): ComponentProps<typeof Post> {
        return {
            appsEnabled: false,
            mmBlocksEnabled: false,
            canDelete: false,
            customEmojiNames: [],
            filesInfo: [],
            isRedactionVerified: true,
            redactionRequiredEpoch: 0,
            hasReactions: false,
            hasReplies: false,
            highlightReplyBar: false,
            isEphemeral: true,
            isPostAddChannelMember: false,
            isChannelWriteDenied: false,
            commentCount: 0,
            location: Screens.CHANNEL,
            post: TestHelper.fakePostModel({
                type: PostTypes.EPHEMERAL,
                userId: 'user-id',
            }),
            isLastPost: false,
            isChannelAutotranslated: false,
        };
    }

    const serverUrl = 'http://www.someserverurl.com';

    beforeEach(async () => {
        const client = await NetworkManager.createClient(serverUrl);
        expect(client).toBeTruthy();
        database = (await TestHelper.setupServerDatabase(serverUrl)).database;
        jest.clearAllMocks();
    });

    afterEach(async () => {
        await TestHelper.tearDown();
        NetworkManager.invalidateClient(serverUrl);
    });

    it('should render author header when ephemeral post has a user id', async () => {
        renderWithEverything(<Post {...getBaseProps()}/>, {database, serverUrl});
        await waitFor(() => {
            expect(Header).toHaveBeenCalled();
            expect(Avatar).toHaveBeenCalled();
        });
        expect(SystemHeader).not.toHaveBeenCalled();
    });

    it('should render system header when ephemeral post has no user id', async () => {
        const props = getBaseProps();
        props.post = TestHelper.fakePostModel({
            type: PostTypes.EPHEMERAL,
            userId: '',
        });

        renderWithEverything(<Post {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(SystemHeader).toHaveBeenCalled();
        });
        expect(Header).not.toHaveBeenCalled();
        expect(Avatar).not.toHaveBeenCalled();
    });
});
