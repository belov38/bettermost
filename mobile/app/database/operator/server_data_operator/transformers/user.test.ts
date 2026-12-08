// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Ringtone} from '@constants/calls';
import {OperationType} from '@constants/database';
import {transformPreferenceRecord, transformUserRecord} from '@database/operator/server_data_operator/transformers/user';
import {createTestConnection} from '@database/operator/utils/create_test_connection';

describe('*** USER Prepare Records Test ***', () => {
    it('=> transformPreferenceRecord: should return an array of type Preference', async () => {
        expect.assertions(3);

        const database = await createTestConnection({databaseName: 'user_prepare_records', setActive: true});
        expect(database).toBeTruthy();

        const preparedRecords = await transformPreferenceRecord({
            action: OperationType.CREATE,
            database: database!,
            value: {
                record: undefined,
                raw: {user_id: '9ciscaqbrpd6d8s68k76xb9bte', category: 'tutorial_step', name: '9ciscaqbrpd6d8s68k76xb9bte', value: '2'},
            },
        });

        expect(preparedRecords).toBeTruthy();
        expect(preparedRecords!.collection.table).toBe('Preference');
    });

    it('=> transformUserRecord: should return an array of type User', async () => {
        expect.assertions(3);

        const database = await createTestConnection({databaseName: 'user_prepare_records', setActive: true});
        expect(database).toBeTruthy();

        const preparedRecords = await transformUserRecord({
            action: OperationType.CREATE,
            database: database!,
            value: {
                record: undefined,
                raw: {
                    id: '9ciscaqbrpd6d8s68k76xb9bte',
                    is_bot: false,
                    create_at: 1599457495881,
                    update_at: 1607683720173,
                    delete_at: 0,
                    username: 'a.l',
                    auth_service: '',
                    email: 'a.l@mattermost.com',
                    nickname: '',
                    first_name: 'A',
                    last_name: 'L',
                    position: 'Mobile Engineer',
                    roles: 'system_user',
                    props: {},
                    notify_props: {
                        desktop: 'all',
                        desktop_sound: 'true',
                        email: 'true',
                        first_name: 'true',
                        mention_keys: '',
                        highlight_keys: '',
                        mark_unread: 'mention',
                        push: 'mention',
                        channel: 'true',
                        auto_responder_active: 'false',
                        auto_responder_message: 'Hello, I am out of office and unable to respond to messages.',
                        comments: 'never',
                        desktop_notification_sound: 'Hello',
                        push_status: 'online',
                        calls_desktop_sound: 'true',
                        calls_mobile_sound: '',
                        calls_notification_sound: Ringtone.Calm,
                        calls_mobile_notification_sound: '',
                    },
                    last_picture_update: 1604686302260,
                    locale: 'en',
                    timezone: {
                        automaticTimezone: 'Indian/Mauritius',
                        manualTimezone: '',
                        useAutomaticTimezone: 'true',
                    },
                },
            },
        });

        expect(preparedRecords).toBeTruthy();
        expect(preparedRecords!.collection.table).toBe('User');
    });

    it('=> transformUserRecord: preserves notifyProps and agent_harness_access across two consecutive sanitized bulk updates', async () => {
        const database = await createTestConnection({databaseName: 'user_prepare_records_bulk', setActive: true});
        expect(database).toBeTruthy();

        const baseUser = {
            id: '9ciscaqbrpd6d8s68k76xb9btz',
            is_bot: false,
            create_at: 1599457495881,
            update_at: 1607683720173,
            delete_at: 0,
            username: 'alice',
            auth_service: '',
            email: 'alice@mattermost.com',
            nickname: '',
            first_name: 'Alice',
            last_name: 'Smith',
            position: '',
            roles: 'system_user',
            props: {agent_harness_access: 'enabled'},
            notify_props: {
                desktop: 'all',
                desktop_sound: 'true',
                email: 'true',
                first_name: 'true',
                mention_keys: '',
                highlight_keys: '',
                mark_unread: 'mention',
                push: 'mention',
                channel: 'true',
                auto_responder_active: 'false',
                auto_responder_message: '',
                comments: 'never',
                desktop_notification_sound: 'Hello',
                push_status: 'online',
                calls_desktop_sound: 'true',
                calls_mobile_sound: '',
                calls_notification_sound: Ringtone.Calm,
                calls_mobile_notification_sound: '',
            },
            last_picture_update: 0,
            locale: 'en',
            timezone: {
                automaticTimezone: 'UTC',
                manualTimezone: '',
                useAutomaticTimezone: 'true',
            },
        } as unknown as UserProfile;

        let created!: Awaited<ReturnType<typeof transformUserRecord>>;
        await database!.write(async () => {
            created = await transformUserRecord({
                action: OperationType.CREATE,
                database: database!,
                value: {record: undefined, raw: baseUser},
            });
            await database!.batch(created);
        });

        // First sanitized bulk update (omits notify_props and private props)
        const bulk1 = {
            ...baseUser,
            update_at: baseUser.update_at + 1000,
            nickname: 'Ally',
            props: undefined,
            notify_props: undefined,
        } as unknown as UserProfile;
        let updated1!: Awaited<ReturnType<typeof transformUserRecord>>;
        await database!.write(async () => {
            updated1 = await transformUserRecord({
                action: OperationType.UPDATE,
                database: database!,
                value: {record: created, raw: bulk1},
            });
            await database!.batch(updated1);
        });
        expect((updated1.props as Record<string, string>)?.agent_harness_access).toBe('enabled');
        expect(updated1.notifyProps?.email).toBe('true');

        // Second consecutive sanitized bulk update must STILL preserve both notifyProps and agent_harness_access
        const bulk2 = {
            ...baseUser,
            update_at: baseUser.update_at + 2000,
            nickname: 'Ally 2',
            props: undefined,
            notify_props: undefined,
        } as unknown as UserProfile;
        let updated2!: Awaited<ReturnType<typeof transformUserRecord>>;
        await database!.write(async () => {
            updated2 = await transformUserRecord({
                action: OperationType.UPDATE,
                database: database!,
                value: {record: updated1, raw: bulk2},
            });
            await database!.batch(updated2);
        });
        expect((updated2.props as Record<string, string>)?.agent_harness_access).toBe('enabled');
        expect(updated2.notifyProps?.email).toBe('true');

        // Authoritative self reset explicitly carrying 'inherit' overwrites the override
        const selfReset = {
            ...baseUser,
            update_at: baseUser.update_at + 2000,
            props: {agent_harness_access: 'inherit'},
        } as unknown as UserProfile;
        let updated3!: Awaited<ReturnType<typeof transformUserRecord>>;
        await database!.write(async () => {
            updated3 = await transformUserRecord({
                action: OperationType.UPDATE,
                database: database!,
                value: {record: updated2, raw: selfReset},
            });
            await database!.batch(updated3);
        });
        expect((updated3.props as Record<string, string>)?.agent_harness_access).toBe('inherit');
    });
});
