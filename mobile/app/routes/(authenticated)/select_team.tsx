// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useIntl} from 'react-intl';

import {DeepLink, Launch, Screens} from '@constants';
import useDidMount from '@hooks/did_mount';
import {useNavigationHeader} from '@hooks/navigation_header';
import {usePropsFromParams} from '@hooks/props_from_params';
import SelectTeamScreen from '@screens/select_team';
import {alertInvalidDeepLink, parseAndHandleDeepLink} from '@utils/deep_link';

import type {DeepLinkWithData, LaunchProps} from '@typings/launch';

export default function SelectTeamRoute() {
    const intl = useIntl();
    const props = usePropsFromParams<LaunchProps>();

    useNavigationHeader({
        showWhenPushed: false,
        animation: 'fade',
    });

    useDidMount(() => {
        if (props.launchType === Launch.DeepLink) {
            if (props.launchError) {
                alertInvalidDeepLink(intl);
                return;
            }

            const deepLink = props.extra as DeepLinkWithData | undefined;
            if (deepLink?.type === DeepLink.Server && deepLink.url) {
                parseAndHandleDeepLink(deepLink.url, intl, Screens.SELECT_TEAM, true).then((result) => {
                    if (result.error && !result.alertShown) {
                        alertInvalidDeepLink(intl);
                    }
                });
            }
        }
    });

    return (<SelectTeamScreen/>);
}
