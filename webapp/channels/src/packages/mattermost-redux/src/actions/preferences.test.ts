// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import nock from 'nock';

import {CollapsedThreads} from '@mattermost/types/config';

import {PreferenceTypes, UserTypes} from 'mattermost-redux/action_types';
import * as Actions from 'mattermost-redux/actions/preferences';
import {loadMe} from 'mattermost-redux/actions/users';
import {Client4} from 'mattermost-redux/client';
import {Preferences} from 'mattermost-redux/constants';
import type {Theme} from 'mattermost-redux/selectors/entities/preferences';

import TestHelper from '../../test/test_helper';
import configureStore from '../../test/test_store';

const OK_RESPONSE = {status: 'OK'};

describe('Actions.Preferences', () => {
    let store = configureStore();
    beforeAll(() => {
        TestHelper.initBasic(Client4);
    });

    beforeEach(() => {
        store = configureStore({
            entities: {
                users: {
                    currentUserId: TestHelper.basicUser!.id,
                },
                general: {
                    config: {
                        CollapsedThreads: CollapsedThreads.ALWAYS_ON,
                    },
                },
            },
        });
    });

    afterAll(() => {
        TestHelper.tearDown();
    });

    it('getMyPreferences', async () => {
        const user = TestHelper.basicUser!;
        const existingPreferences = [
            {
                user_id: user.id,
                category: 'test',
                name: 'test1',
                value: 'test',
            },
            {
                user_id: user.id,
                category: 'test',
                name: 'test2',
                value: 'test',
            },
        ];

        nock(Client4.getUsersRoute()).
            put(`/${TestHelper.basicUser!.id}/preferences`).
            reply(200, OK_RESPONSE);
        await Client4.savePreferences(user.id, existingPreferences);

        nock(Client4.getUsersRoute()).
            get('/me/preferences').
            reply(200, existingPreferences);
        await store.dispatch(Actions.getMyPreferences());

        const state = store.getState();
        const {myPreferences} = state.entities.preferences;

        // first preference doesn't exist
        expect(myPreferences['test--test1']).toBeTruthy();
        expect(existingPreferences[0]).toEqual(myPreferences['test--test1']);

        // second preference doesn't exist
        expect(myPreferences['test--test2']).toBeTruthy();
        expect(existingPreferences[1]).toEqual(myPreferences['test--test2']);
    });

    it('savePrefrences', async () => {
        const user = TestHelper.basicUser!;
        const existingPreferences = [
            {
                user_id: user.id,
                category: 'test',
                name: 'test1',
                value: 'test',
            },
        ];

        nock(Client4.getUsersRoute()).
            put(`/${TestHelper.basicUser!.id}/preferences`).
            reply(200, OK_RESPONSE);
        await Client4.savePreferences(user.id, existingPreferences);

        nock(Client4.getUsersRoute()).
            get('/me/preferences').
            reply(200, existingPreferences);
        await store.dispatch(Actions.getMyPreferences());

        const preferences = [
            {
                user_id: user.id,
                category: 'test',
                name: 'test2',
                value: 'test',
            },
            {
                user_id: user.id,
                category: 'test',
                name: 'test3',
                value: 'test',
            },
        ];

        nock(Client4.getUsersRoute()).
            put(`/${TestHelper.basicUser!.id}/preferences`).
            reply(200, OK_RESPONSE);
        await store.dispatch(Actions.savePreferences(user.id, preferences));

        const state = store.getState();
        const {myPreferences} = state.entities.preferences;

        // first preference doesn't exist
        expect(myPreferences['test--test1']).toBeTruthy();
        expect(existingPreferences[0]).toEqual(myPreferences['test--test1']);

        // second preference doesn't exist
        expect(myPreferences['test--test2']).toBeTruthy();
        expect(preferences[0]).toEqual(myPreferences['test--test2']);

        // third preference doesn't exist
        expect(myPreferences['test--test3']).toBeTruthy();
        expect(preferences[1]).toEqual(myPreferences['test--test3']);
    });

    it('deletePreferences', async () => {
        const user = TestHelper.basicUser!;
        const existingPreferences = [
            {
                user_id: user.id,
                category: 'test',
                name: 'test1',
                value: 'test',
            },
            {
                user_id: user.id,
                category: 'test',
                name: 'test2',
                value: 'test',
            },
            {
                user_id: user.id,
                category: 'test',
                name: 'test3',
                value: 'test',
            },
        ];

        nock(Client4.getUsersRoute()).
            put(`/${TestHelper.basicUser!.id}/preferences`).
            reply(200, OK_RESPONSE);
        await Client4.savePreferences(user.id, existingPreferences);

        nock(Client4.getUsersRoute()).
            get('/me/preferences').
            reply(200, existingPreferences);
        await store.dispatch(Actions.getMyPreferences());

        nock(Client4.getUsersRoute()).
            post(`/${TestHelper.basicUser!.id}/preferences/delete`).
            reply(200, OK_RESPONSE);
        await store.dispatch(Actions.deletePreferences(user.id, [
            existingPreferences[0],
            existingPreferences[2],
        ]));

        const state = store.getState();
        const {myPreferences} = state.entities.preferences;

        // deleted preference still exists
        expect(!myPreferences['test--test1']).toBeTruthy();

        // second preference doesn't exist
        expect(myPreferences['test--test2']).toBeTruthy();
        expect(existingPreferences[1]).toEqual(myPreferences['test--test2']);

        // third preference doesn't exist
        expect(!myPreferences['test--test3']).toBeTruthy();
    });

    it('saveTheme', async () => {
        const user = TestHelper.basicUser!;
        const team = TestHelper.basicTeam!;
        const existingPreferences = [
            {
                user_id: user.id,
                category: 'theme',
                name: team.id,
                value: JSON.stringify({
                    type: 'Mattermost',
                }),
            },
        ];

        nock(Client4.getUsersRoute()).
            put(`/${TestHelper.basicUser!.id}/preferences`).
            reply(200, OK_RESPONSE);
        await Client4.savePreferences(user.id, existingPreferences);

        nock(Client4.getUsersRoute()).
            get('/me/preferences').
            reply(200, existingPreferences);
        await store.dispatch(Actions.getMyPreferences());

        const newTheme = {
            type: 'Mattermost Dark',
        } as unknown as Theme;
        nock(Client4.getUsersRoute()).
            put(`/${TestHelper.basicUser!.id}/preferences`).
            reply(200, {...OK_RESPONSE, theme_revision: '42'});
        await store.dispatch(Actions.saveTheme(team.id, newTheme));

        const state = store.getState();
        const {myPreferences} = state.entities.preferences;

        // theme preference doesn't exist
        expect(myPreferences[`theme--${team.id}`]).toBeTruthy();
        const saved = myPreferences[`theme--${team.id}`];
        expect(saved.value).toEqual(JSON.stringify(newTheme));
        expect(saved.revision).toBe('42');

        store.dispatch({type: PreferenceTypes.DELETED_PREFERENCES, data: [{...saved, revision: '41'}]});
        expect(store.getState().entities.preferences.myPreferences[`theme--${team.id}`]).toEqual(saved);

        const global = {...saved, name: '', value: JSON.stringify(Preferences.THEMES.denim)};
        const request = nock(Client4.getUsersRoute()).
            put(`/${user.id}/preferences/theme`, (body) => body[1]?.revision === '42').
            reply(200, [global]);
        const result = await store.dispatch(Actions.saveTheme('', Preferences.THEMES.denim, true));
        expect(request.isDone()).toBe(true);
        expect(result.data).toEqual([]);
    });

    it('reports a rejected theme write without replacing the saved preferences', async () => {
        const before = store.getState().entities.preferences.myPreferences;
        nock(Client4.getUsersRoute()).
            put(`/${TestHelper.basicUser!.id}/preferences/theme`).
            reply(404, {message: 'Unsupported route'});
        const result = await store.dispatch(Actions.saveTheme('', Preferences.THEMES.telegramlight, true));
        expect(result.error).toBeTruthy();
        expect(store.getState().entities.preferences.myPreferences).toEqual(before);
    });

    it('keeps newer WebSocket edits and deletions when a global save response arrives late', async () => {
        const user = TestHelper.basicUser!;
        const old = {user_id: user.id, category: 'theme', name: 'updated', value: '{}', revision: '1'};
        const removed = {...old, name: 'removed'};
        const recreated = {...old, name: 'recreated'};
        const newer = {...old, revision: '2'};
        const replacement = {...recreated, revision: '3'};
        store.dispatch({type: PreferenceTypes.RECEIVED_PREFERENCES, data: [old, removed, recreated]});
        jest.spyOn(Client4, 'saveGlobalTheme').mockImplementationOnce(async (_, theme) => {
            store.dispatch({type: PreferenceTypes.RECEIVED_PREFERENCES, data: [newer, replacement]});
            store.dispatch({type: PreferenceTypes.DELETED_PREFERENCES, data: [removed]});
            return [theme, old, removed];
        });
        const result = await store.dispatch(Actions.saveTheme('', Preferences.THEMES.telegramlight, true));
        expect(result.data).toEqual(['updated', 'recreated']);
        const prefs = store.getState().entities.preferences.myPreferences;
        expect(prefs['theme--removed']).toBeUndefined();
        expect(prefs['theme--updated']).toEqual(newer);
        expect(prefs['theme--recreated']).toEqual(replacement);
        jest.restoreAllMocks();
    });

    it('only removes team themes unchanged since the global save started', async () => {
        const user = TestHelper.basicUser!;
        TestHelper.mockLogin();
        store.dispatch({
            type: UserTypes.LOGIN_SUCCESS,
        });
        await store.dispatch(loadMe());

        const theme = {
            type: 'Mattermost Dark',
        };
        const existingPreferences = [
            {
                user_id: user.id,
                category: 'theme',
                name: '',
                value: JSON.stringify(theme),
            },
            {
                user_id: user.id,
                category: 'theme',
                name: TestHelper.generateId(),
                value: JSON.stringify({
                    type: 'Mattermost',
                }),
            },
            {
                user_id: user.id,
                category: 'theme',
                name: TestHelper.generateId(),
                value: JSON.stringify({
                    type: 'Mattermost',
                }),
            },
        ];

        nock(Client4.getUsersRoute()).
            put(`/${user.id}/preferences`).
            reply(200, OK_RESPONSE);
        await Client4.savePreferences(user.id, existingPreferences);

        nock(Client4.getUsersRoute()).
            get('/me/preferences').
            reply(200, existingPreferences);
        await store.dispatch(Actions.getMyPreferences());

        const added = {...existingPreferences[1], name: TestHelper.generateId()};
        const changed = {...existingPreferences[2], value: JSON.stringify({type: 'DiscordDark'})};
        const next = {...existingPreferences[0], value: JSON.stringify(Preferences.THEMES.telegramlight)};
        nock(Client4.getUsersRoute()).
            put(`/${user.id}/preferences/theme`, [next, ...existingPreferences.slice(1)]).
            reply(200, [next, changed]);
        const saving = store.dispatch(Actions.saveTheme('', Preferences.THEMES.telegramlight, true));
        store.dispatch({type: PreferenceTypes.RECEIVED_PREFERENCES, data: [added]});
        const result = await saving;
        expect(result.data).toEqual(expect.arrayContaining([existingPreferences[2].name, added.name]));
        expect(result.data).toHaveLength(2);

        const state = store.getState();
        const {myPreferences} = state.entities.preferences;

        expect(myPreferences['theme--']).toBeTruthy();
        expect(myPreferences[`theme--${existingPreferences[1].name}`]).toBeUndefined();
        expect(myPreferences[`theme--${existingPreferences[2].name}`]).toEqual(changed);
        expect(myPreferences[`theme--${added.name}`]).toEqual(added);
    });
});
