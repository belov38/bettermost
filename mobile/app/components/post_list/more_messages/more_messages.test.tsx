// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type ComponentProps} from 'react';

import {resetMessageCount} from '@actions/local/channel';
import {Preferences} from '@constants';
import {act, fireEvent, renderWithIntlAndTheme} from '@test/intl-test-helper';

import MoreMessages from './more_messages';

import type {ViewToken} from 'react-native';

jest.mock('@actions/local/channel', () => ({
    resetMessageCount: jest.fn(),
}));

jest.mock('@calls/hooks', () => ({
    useCallsAdjustment: () => 0,
}));

const TEST_ID = 'post_list.more_messages_button';

describe('components/post_list/MoreMessages', () => {
    let viewableListener: ((items: ViewToken[]) => void) | undefined;

    const makeProps = (overrides: Partial<ComponentProps<typeof MoreMessages>> = {}): ComponentProps<typeof MoreMessages> => ({
        channelId: 'channel-id',
        newMessageLineIndex: 5,
        posts: Array.from({length: 8}, (_, i) => ({type: 'post', value: {currentPost: {id: `p${i}`}}})) as unknown as ComponentProps<typeof MoreMessages>['posts'],
        registerScrollEndIndexListener: () => () => undefined,
        registerViewableItemsListener: (fn) => {
            viewableListener = fn;
            return () => {
                viewableListener = undefined;
            };
        },
        scrollToIndex: jest.fn(),
        unreadCount: 4,
        theme: Preferences.THEMES.denim,
        testID: TEST_ID,
        ...overrides,
    });

    const viewItems = (indexes: number[]) => act(() => {
        viewableListener?.(indexes.map((index) => ({index, isViewable: true, item: {}, key: `${index}`})));
    });

    beforeEach(() => {
        jest.clearAllMocks();
        viewableListener = undefined;
    });

    it('should keep the banner hidden and untouchable before any unread is counted', () => {
        const {getByTestId} = renderWithIntlAndTheme(<MoreMessages {...makeProps()}/>);
        const container = getByTestId(`${TEST_ID}.container`, {includeHiddenElements: true});

        expect(container.props.pointerEvents).toBe('none');
        expect(container).toHaveAnimatedStyle({opacity: 0});
    });

    it('should show the remaining count while the new message line is off screen', () => {
        const {getByTestId, getByText} = renderWithIntlAndTheme(<MoreMessages {...makeProps()}/>);

        viewItems([1, 2]);

        const container = getByTestId(`${TEST_ID}.container`, {includeHiddenElements: true});
        expect(container.props.pointerEvents).toBe('box-none');
        expect(getByText('2 new messages')).toBeTruthy();
    });

    it('should hide the banner when the close button is pressed', () => {
        const {getByTestId} = renderWithIntlAndTheme(<MoreMessages {...makeProps()}/>);

        viewItems([1, 2]);
        fireEvent.press(getByTestId(`${TEST_ID}.close`));

        expect(getByTestId(`${TEST_ID}.container`, {includeHiddenElements: true}).props.pointerEvents).toBe('none');
        expect(resetMessageCount).toHaveBeenCalledWith(expect.any(String), 'channel-id');
    });

    it('should hide the banner when the unread count drops to zero', () => {
        const props = makeProps();
        const {getByTestId, rerender} = renderWithIntlAndTheme(<MoreMessages {...props}/>);

        viewItems([1, 2]);
        expect(getByTestId(`${TEST_ID}.container`, {includeHiddenElements: true}).props.pointerEvents).toBe('box-none');

        rerender(
            <MoreMessages
                {...props}
                unreadCount={0}
            />,
        );

        expect(getByTestId(`${TEST_ID}.container`, {includeHiddenElements: true}).props.pointerEvents).toBe('none');
    });

    it('should show the banner again in another channel with the same unread count after closing it', () => {
        const props = makeProps();
        const {getByTestId, rerender} = renderWithIntlAndTheme(<MoreMessages {...props}/>);

        viewItems([1, 2]);
        fireEvent.press(getByTestId(`${TEST_ID}.close`));

        rerender(
            <MoreMessages
                {...props}
                channelId='other-channel-id'
            />,
        );
        viewItems([1, 2]);

        expect(getByTestId(`${TEST_ID}.container`, {includeHiddenElements: true}).props.pointerEvents).toBe('box-none');
    });
});
