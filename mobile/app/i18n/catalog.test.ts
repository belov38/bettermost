// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {getIntlShape} from '@utils/general';

import {getTranslations} from './index';

describe('English and Russian mobile catalogs', () => {
    it('should provide a nonempty Russian translation for every English message after merging overrides', () => {
        const english = getTranslations('en');
        const russian = getTranslations('ru-RU');

        expect(russian['general_settings.agent_environment']).toBe('Агенты');
        expect(Object.keys(english).filter((key) => !english[key]?.trim() || !russian[key]?.trim())).toEqual([]);
    });

    it('should use plural subjects for grouped join events in the channel timeline', () => {
        const intl = getIntlShape('ru');
        const group = {id: 'last_users_message.others'};
        const action = {id: 'last_users_message.joined_team.type'};

        expect(intl.formatMessage(group, {numOthers: 7}) + intl.formatMessage(action)).
            toBe('ещё 7 участников **присоединились к команде**.');
    });

    it('should show a scheduled message count and preserve the thread context', () => {
        const intl = getIntlShape('ru');
        const message = {id: 'scheduled_post.channel_indicator.thread'};

        expect(intl.formatMessage(message, {count: 2})).toBe('В обсуждении запланировано 2 сообщения.');
    });

    it.each([
        [1, '1 ответ', '1 reply'],
        [2, '2 ответа', '2 replies'],
        [5, '5 ответов', '5 replies'],
        [11, '11 ответов', '11 replies'],
        [21, '21 ответ', '21 replies'],
    ])('should format %i replies in both languages', (repliesCount, russian, english) => {
        const message = {id: 'thread.repliesCount'};
        expect(getIntlShape('ru').formatMessage(message, {repliesCount})).toBe(russian);
        expect(getIntlShape('en').formatMessage(message, {repliesCount})).toBe(english);
    });
});
