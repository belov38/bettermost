// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useState} from 'react';
import {useIntl} from 'react-intl';

import {retryInitialTeamAndChannel} from '@actions/remote/retry';
import LoadingError from '@components/loading_error';
import {Screens} from '@constants';
import {useServerDisplayName, useServerUrl} from '@context/server';
import DatabaseManager from '@database/manager';
import {navigateToScreen} from '@screens/navigation';
import {setTeamLoading} from '@store/team_load_store';

const LoadCategoriesError = () => {
    const {formatMessage} = useIntl();
    const serverUrl = useServerUrl();
    const serverName = useServerDisplayName();
    const [loading, setLoading] = useState(false);

    const onRetryTeams = useCallback(async () => {
        setLoading(true);

        setTeamLoading(serverUrl, true);
        const {error, noTeams} = await retryInitialTeamAndChannel(serverUrl);
        setTeamLoading(serverUrl, false);

        if (noTeams) {
            const activeServerUrl = await DatabaseManager.getActiveServerUrl();
            if (activeServerUrl === serverUrl && navigateToScreen(Screens.SELECT_TEAM, undefined, true)) {
                return;
            }
            setLoading(false);
            return;
        }

        if (error) {
            setLoading(false);
        }
    }, [serverUrl]);

    return (
        <LoadingError
            loading={loading}
            message={formatMessage({id: 'load_categories_error.message', defaultMessage: 'There was a problem loading content for this server.'})}
            onRetry={onRetryTeams}
            title={formatMessage({id: 'load_categories_error.title', defaultMessage: "Couldn't load categories for {serverName}"}, {serverName})}
        />
    );
};

export default LoadCategoriesError;
