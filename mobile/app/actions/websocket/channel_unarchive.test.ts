// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import * as categoryLocalActions from '@actions/local/category';
import {CHANNELS_CATEGORY, MANAGED_LOCAL_CATEGORY_PREFIX} from '@constants/categories';
import {MM_TABLES, SYSTEM_IDENTIFIERS} from '@constants/database';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import * as channelQueries from '@queries/servers/channel';
import {getChannelById, getMyChannel, queryMyChannelsByTeam} from '@queries/servers/channel';
import EphemeralStore from '@store/ephemeral_store';
import TestHelper from '@test/test_helper';

import {handleChannelDeletedEvent, handleChannelUnarchiveEvent, handleUserRemovedFromChannelEvent} from './channel';

import type CategoryChannelModel from '@typings/database/models/servers/category_channel';
import type ChannelModel from '@typings/database/models/servers/channel';

jest.mock('@database/manager');

const serverUrl = 'channel-unarchive.test.com';
const teamId = 'unarchive-team';
const userId = 'unarchive-user';
const channelId = 'unarchive-channel';
const categoryId = 'unarchive-category';
const {CATEGORY, CHANNEL, MY_CHANNEL, CATEGORY_CHANNEL} = MM_TABLES.SERVER;

describe('channel unarchive persistence (GH-26673)', () => {
    const getChannel = jest.fn();
    const getChannelMember = jest.fn();
    const getPropertyValues = jest.fn();
    const msg = {data: {channel_id: channelId}};
    let channel: Channel;
    let member: ChannelMembership;

    const waitForChannelFetch = async () => {
        while (getChannel.mock.calls.length === 0) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    };

    beforeEach(async () => {
        await DatabaseManager.init([serverUrl]);
        const {operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: userId}], prepareRecordsOnly: false});
        await operator.handleCategories({
            categories: [{...TestHelper.fakeCategory(teamId), id: categoryId, type: CHANNELS_CATEGORY}],
            prepareRecordsOnly: false,
        });
        channel = {...TestHelper.fakeChannelWithId(teamId), id: channelId, delete_at: 0};
        member = TestHelper.fakeChannelMember({channel_id: channelId, user_id: userId});
        getChannel.mockReset().mockResolvedValue(channel);
        getChannelMember.mockReset().mockResolvedValue(member);
        getPropertyValues.mockReset().mockResolvedValue([]);
        jest.spyOn(NetworkManager, 'getClient').mockReturnValue({
            getChannel,
            getChannelMember,
            getPropertyValues,
        } as unknown as ReturnType<typeof NetworkManager.getClient>);
        EphemeralStore.removeArchivingChannel(channelId);
    });

    afterEach(async () => {
        EphemeralStore.removeArchivingChannel(channelId);
        jest.restoreAllMocks();
        await DatabaseManager.destroyServerDatabase(serverUrl);
    });

    it('should restore an archived channel already stored locally without fetching it', async () => {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        await operator.handleChannel({channels: [{...channel, delete_at: 123}], prepareRecordsOnly: false});

        await handleChannelUnarchiveEvent(serverUrl, msg);

        expect((await getChannelById(database, channelId))?.deleteAt).toBe(0);
        expect(await database.get(CHANNEL).query().fetchCount()).toBe(1);
        expect(getChannel).not.toHaveBeenCalled();
    });

    it('should recover a missing channel with membership and sidebar category without restarting', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        expect(await getChannelById(database, channelId)).toBeUndefined();

        await handleChannelUnarchiveEvent(serverUrl, msg);

        expect(getChannel).toHaveBeenCalledWith(channelId, undefined);
        expect(getChannelMember).toHaveBeenCalledWith(channelId, 'me', undefined);
        expect((await getChannelById(database, channelId))?.deleteAt).toBe(0);
        expect(await getMyChannel(database, channelId)).toBeDefined();
        expect(await queryMyChannelsByTeam(database, teamId).fetchIds()).toEqual([channelId]);
        const mappings = await database.get(CATEGORY_CHANNEL).query().fetch();
        expect(mappings).toHaveLength(1);
        expect(mappings[0]).toEqual(expect.objectContaining({categoryId, channelId}));
    });

    it('should keep one channel membership and category entry when the event is delivered twice', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);

        await handleChannelUnarchiveEvent(serverUrl, msg);
        await handleChannelUnarchiveEvent(serverUrl, msg);

        expect(await database.get(CHANNEL).query().fetchCount()).toBe(1);
        expect(await database.get(MY_CHANNEL).query().fetchCount()).toBe(1);
        expect(await database.get(CATEGORY_CHANNEL).query().fetchCount()).toBe(1);
        expect(getChannel).toHaveBeenCalledTimes(1);
    });

    it('should share recovery when duplicate events arrive concurrently', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);

        await Promise.all([
            handleChannelUnarchiveEvent(serverUrl, msg),
            handleChannelUnarchiveEvent(serverUrl, msg),
        ]);

        expect(await database.get(CHANNEL).query().fetchCount()).toBe(1);
        expect(await database.get(MY_CHANNEL).query().fetchCount()).toBe(1);
        expect(await database.get(CATEGORY_CHANNEL).query().fetchCount()).toBe(1);
        expect(getChannel).toHaveBeenCalledTimes(1);
        expect(getChannelMember).toHaveBeenCalledTimes(1);
    });

    it('should leave no partial records when the membership cannot be fetched and allow a later retry', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        getChannelMember.mockRejectedValueOnce(new Error('membership unavailable'));

        await handleChannelUnarchiveEvent(serverUrl, msg);

        expect(await database.get(CHANNEL).query().fetchCount()).toBe(0);
        expect(await database.get(MY_CHANNEL).query().fetchCount()).toBe(0);
        expect(await database.get(CATEGORY_CHANNEL).query().fetchCount()).toBe(0);

        await handleChannelUnarchiveEvent(serverUrl, msg);

        expect(await getMyChannel(database, channelId)).toBeDefined();
        expect(getChannelMember).toHaveBeenCalledTimes(2);
    });

    it('should not restore the channel when it is archived again while recovery is fetching', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        let releaseChannel: (value: Channel) => void = () => {};
        getChannel.mockReturnValueOnce(new Promise<Channel>((resolve) => {
            releaseChannel = resolve;
        }));

        const recovery = handleChannelUnarchiveEvent(serverUrl, msg);
        await waitForChannelFetch();
        await handleChannelDeletedEvent(serverUrl, {data: {channel_id: channelId, delete_at: 456}} as WebSocketMessage);
        releaseChannel(channel);
        await recovery;

        expect(await getChannelById(database, channelId)).toBeUndefined();
        expect(await getMyChannel(database, channelId)).toBeUndefined();
        expect(await database.get(CATEGORY_CHANNEL).query().fetchCount()).toBe(0);
    });

    it('should restore the channel when it is unarchived again after an archive during recovery', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        let releaseChannel: (value: Channel) => void = () => {};
        getChannel.mockReturnValueOnce(new Promise<Channel>((resolve) => {
            releaseChannel = resolve;
        }));

        const firstRecovery = handleChannelUnarchiveEvent(serverUrl, msg);
        await waitForChannelFetch();
        await handleChannelDeletedEvent(serverUrl, {data: {channel_id: channelId, delete_at: 456}} as WebSocketMessage);
        const secondRecovery = handleChannelUnarchiveEvent(serverUrl, msg);
        releaseChannel(channel);
        await Promise.all([firstRecovery, secondRecovery]);

        expect((await getChannelById(database, channelId))?.deleteAt).toBe(0);
        expect(await getMyChannel(database, channelId)).toBeDefined();
        expect(getChannel).toHaveBeenCalledTimes(2);
    });

    it('should drop a queued unarchive when a newer archive arrives before it runs', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        let releaseChannel: (value: Channel) => void = () => {};
        getChannel.mockReturnValueOnce(new Promise<Channel>((resolve) => {
            releaseChannel = resolve;
        }));
        const archived = {data: {channel_id: channelId, delete_at: 456}} as WebSocketMessage;

        const firstRecovery = handleChannelUnarchiveEvent(serverUrl, msg);
        await waitForChannelFetch();
        await handleChannelDeletedEvent(serverUrl, archived);
        const secondRecovery = handleChannelUnarchiveEvent(serverUrl, msg);
        await handleChannelDeletedEvent(serverUrl, archived);
        releaseChannel(channel);
        await Promise.all([firstRecovery, secondRecovery]);

        expect(await getChannelById(database, channelId)).toBeUndefined();
        expect(await getMyChannel(database, channelId)).toBeUndefined();
        expect(getChannel).toHaveBeenCalledTimes(1);
    });

    it('should ignore the event while the channel is being archived locally', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        EphemeralStore.addArchivingChannel(channelId);

        await handleChannelUnarchiveEvent(serverUrl, msg);

        expect(await getChannelById(database, channelId)).toBeUndefined();
        expect(getChannel).not.toHaveBeenCalled();
    });

    it('should not fetch a channel after its server database has been removed', async () => {
        await DatabaseManager.destroyServerDatabase(serverUrl);

        await expect(handleChannelUnarchiveEvent(serverUrl, msg)).resolves.toBeUndefined();

        expect(getChannel).not.toHaveBeenCalled();
    });

    it('should cancel prepared sibling category updates when recovery is superseded after preparation', async () => {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const siblingChannelId = 'existing-channel';
        await operator.handleChannel({
            channels: [{...TestHelper.fakeChannelWithId(teamId), id: siblingChannelId, delete_at: 0}],
            prepareRecordsOnly: false,
        });
        await operator.handleCategoryChannels({
            categoryChannels: [{
                id: `${teamId}_${siblingChannelId}`,
                category_id: categoryId,
                channel_id: siblingChannelId,
                sort_order: 0,
            }],
            prepareRecordsOnly: false,
        });

        const origAddToDefault = categoryLocalActions.addChannelToDefaultCategory;
        jest.spyOn(categoryLocalActions, 'addChannelToDefaultCategory').mockImplementationOnce(async (...args) => {
            const res = await origAddToDefault(...args);
            await handleChannelDeletedEvent(serverUrl, {data: {channel_id: channelId, delete_at: 456}} as WebSocketMessage);
            return res;
        });

        await handleChannelUnarchiveEvent(serverUrl, msg);

        expect(await getChannelById(database, channelId)).toBeUndefined();
        const mappings = await database.get<CategoryChannelModel>(CATEGORY_CHANNEL).query().fetch();
        expect(mappings).toHaveLength(1);
        expect(mappings[0].channelId).toBe(siblingChannelId);
        expect(mappings[0].sortOrder).toBe(0);
        expect(mappings[0]._preparedState).toBeNull();
    });

    it('should abort managed category creation if the channel is archived during property fetch', async () => {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        await operator.handleUsers({users: [TestHelper.fakeUser({id: userId})], prepareRecordsOnly: false});
        await operator.handleConfigs({
            configs: [{id: 'EnableManagedChannelCategories', value: 'true'}],
            configsToDelete: [],
            prepareRecordsOnly: false,
        });

        let releaseProps: (value: Array<{value: string}>) => void = () => {};
        getPropertyValues.mockReturnValueOnce(new Promise<Array<{value: string}>>((resolve) => {
            releaseProps = resolve;
        }));

        const recovery = handleChannelUnarchiveEvent(serverUrl, msg);
        while (getPropertyValues.mock.calls.length === 0) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        await handleChannelDeletedEvent(serverUrl, {data: {channel_id: channelId, delete_at: 456}} as WebSocketMessage);
        releaseProps([{value: 'Engineering'}]);
        await recovery;

        const categories = await database.get(CATEGORY).query().fetch();
        expect(categories.filter((c) => c.id.startsWith(MANAGED_LOCAL_CATEGORY_PREFIX))).toHaveLength(0);
    });

    it('should not restore the channel if the current user is removed while recovery is fetching', async () => {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        await operator.handleUsers({users: [TestHelper.fakeUser({id: userId})], prepareRecordsOnly: false});

        let releaseChannel: (value: Channel) => void = () => {};
        getChannel.mockReturnValueOnce(new Promise<Channel>((resolve) => {
            releaseChannel = resolve;
        }));

        const recovery = handleChannelUnarchiveEvent(serverUrl, msg);
        await waitForChannelFetch();
        await handleUserRemovedFromChannelEvent(serverUrl, {
            data: {channel_id: channelId},
            broadcast: {user_id: userId},
        });
        releaseChannel(channel);
        await recovery;

        expect(await getChannelById(database, channelId)).toBeUndefined();
        expect(await getMyChannel(database, channelId)).toBeUndefined();
        expect(await database.get(CATEGORY_CHANNEL).query().fetchCount()).toBe(0);
    });

    it('should not reset deleteAt to 0 if an archive completes while the existing-channel lookup is pending', async () => {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        await operator.handleUsers({users: [TestHelper.fakeUser({id: userId})], prepareRecordsOnly: false});
        await operator.handleConfigs({
            configs: [{id: 'ExperimentalViewArchivedChannels', value: 'true'}],
            configsToDelete: [],
            prepareRecordsOnly: false,
        });
        await operator.handleChannel({channels: [{...channel, delete_at: 123}], prepareRecordsOnly: false});

        const existingModel = await getChannelById(database, channelId);
        const origGetChannelById = channelQueries.getChannelById;
        let releaseLookup: (value: ChannelModel | undefined) => void = () => {};
        let markLookupStarted: () => void = () => {};
        const lookupStarted = new Promise<void>((resolve) => {
            markLookupStarted = resolve;
        });
        jest.spyOn(channelQueries, 'getChannelById').mockImplementationOnce(() => {
            markLookupStarted();
            return new Promise<ChannelModel | undefined>((resolve) => {
                releaseLookup = resolve;
            });
        }).mockImplementation(origGetChannelById);

        const recovery = handleChannelUnarchiveEvent(serverUrl, msg);
        await lookupStarted;

        await handleChannelDeletedEvent(serverUrl, {data: {channel_id: channelId, delete_at: 456}} as WebSocketMessage);
        releaseLookup(existingModel);
        await recovery;

        expect((await origGetChannelById(database, channelId))?.deleteAt).toBe(456);
    });
});
