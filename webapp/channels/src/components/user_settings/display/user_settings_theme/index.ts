// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {connect} from 'react-redux';
import {bindActionCreators} from 'redux';
import type {Dispatch} from 'redux';

import {saveTheme} from 'mattermost-redux/actions/preferences';
import {getConfig} from 'mattermost-redux/selectors/entities/general';
import {getTheme, getThemePreferences} from 'mattermost-redux/selectors/entities/preferences';
import {getCurrentTeamId, getMyTeamsCount} from 'mattermost-redux/selectors/entities/teams';

import {openModal} from 'actions/views/modals';

import type {GlobalState} from 'types/store';

import UserSettingsTheme from './user_settings_theme';

function mapStateToProps(state: GlobalState) {
    const themePreferences = getThemePreferences(state);
    return {
        currentTeamId: getCurrentTeamId(state),
        theme: getTheme(state),
        allowedThemes: getConfig(state).AllowedThemes?.split(',').map((name) => name.trim()).filter(Boolean),
        applyToAllTeams: themePreferences.length <= 1,
        exceedsThemeLimit: themePreferences.filter((pref) => pref.name !== '').length > 100,
        showAllTeamsCheckbox: getMyTeamsCount(state) > 1,
    };
}

function mapDispatchToProps(dispatch: Dispatch) {
    return {
        actions: bindActionCreators({
            saveTheme,
            openModal,
        }, dispatch),
    };
}

export default connect(mapStateToProps, mapDispatchToProps)(UserSettingsTheme);
