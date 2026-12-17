// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {withDatabase, withObservables} from '@nozbe/watermelondb/react';
import {switchMap, combineLatestWith, map} from 'rxjs/operators';

import {Preferences} from '@constants';
import {getDisplayNamePreferenceAsBool} from '@helpers/api/preference';
import {DEFAULT_LOCALE} from '@i18n';
import {queryDisplayNamePreferences} from '@queries/servers/preference';
import {observeCurrentTeamId, observeOnlyUnreads} from '@queries/servers/system';
import {observeCurrentUser} from '@queries/servers/user';
import {getUserTimezone} from '@utils/user';

import Categories from './categories';
import {observeFlattenedCategories} from './helpers/observe_flattened_categories';

import type {WithDatabaseArgs} from '@typings/database/database';

type Props = WithDatabaseArgs & {
    isTablet: boolean;
};

const enhanced = withObservables(['isTablet'], ({database, isTablet}: Props) => {
    const currentTeamId = observeCurrentTeamId(database);
    const currentUser = observeCurrentUser(database);
    const onlyUnreads = observeOnlyUnreads(database);

    const categoriesData = currentUser.pipe(
        combineLatestWith(onlyUnreads, currentTeamId),
        switchMap(([user, isOnlyUnreads, teamId]) => {
            return observeFlattenedCategories(
                database,
                user?.id || '',
                user?.locale || DEFAULT_LOCALE,
                isTablet,
                isOnlyUnreads,
                teamId,
            );
        }),
    );

    const flattenedItems = categoriesData.pipe(map((data) => data.items));
    const unreadChannelIds = categoriesData.pipe(map((data) => data.unreadChannelIds));

    return {
        timezone: currentUser.pipe(map((user) => getUserTimezone(user))),
        military: queryDisplayNamePreferences(database, Preferences.USE_MILITARY_TIME).observeWithColumns(['value']).pipe(
            map((prefs) => getDisplayNamePreferenceAsBool(prefs, Preferences.USE_MILITARY_TIME)),
        ),
        flattenedItems,
        unreadChannelIds,
        onlyUnreads,
        currentTeamId,
    };
});

export default withDatabase(enhanced(Categories));
