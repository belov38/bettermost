// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {useIntl} from 'react-intl';
import {Text, View} from 'react-native';

import {SYSTEM_AGENT_BOT_USERNAME} from '@agents/queries/harness';
import ProfilePicture from '@components/profile_picture';
import {BotTag, GuestTag} from '@components/tag';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type UserModel from '@typings/database/models/servers/user';

type Props = {
    displayName?: string;
    user?: UserModel;
    hideGuestTags: boolean;
}

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        alignItems: 'center',
        flexDirection: 'row',
    },
    displayName: {
        flexDirection: 'row',
        gap: 12,
        alignItems: 'center',
    },
    position: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...typography('Body', 200),
    },
    titleContainer: {
        flex: 1,
        marginLeft: 16,
    },
    title: {
        color: theme.centerChannelColor,
        ...typography('Heading', 700, 'SemiBold'),
        flexShrink: 1,
    },
}));

const DirectMessage = ({
    displayName,
    user,
    hideGuestTags,
}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const directMessageUserTestId = `channel_info.title.direct_message.${user?.id}`;

    const botDescription = user?.isBot ? user.props?.bot_description : undefined;
    const hasDefaultAgentDescription = user?.username === SYSTEM_AGENT_BOT_USERNAME && botDescription === 'Bettermost Native AI Agent';

    return (
        <View
            style={styles.container}
            testID={directMessageUserTestId}
        >
            <ProfilePicture
                author={user}
                size={64}
                iconSize={64}
                showStatus={true}
                statusSize={24}
                testID={`${directMessageUserTestId}.profile_picture`}
            />
            <View style={styles.titleContainer}>
                <View style={styles.displayName}>
                    <Text
                        numberOfLines={1}
                        style={styles.title}
                        testID={`${directMessageUserTestId}.display_name`}
                    >
                        {displayName}
                    </Text>
                    {user?.isGuest && !hideGuestTags &&
                    <GuestTag
                        size={'m'}
                        testID={`${directMessageUserTestId}.guest.tag`}
                    />
                    }
                    {user?.isBot &&
                    <BotTag
                        size={'m'}
                        testID={`${directMessageUserTestId}.bot.tag`}
                    />
                    }
                </View>
                {Boolean(user?.position) &&
                <Text
                    style={styles.position}
                    testID={`${directMessageUserTestId}.position`}
                >
                    {user?.position}
                </Text>
                }
                {Boolean(botDescription) &&
                <Text
                    style={styles.position}
                    testID={`${directMessageUserTestId}.bot_description`}
                >
                    {hasDefaultAgentDescription ? intl.formatMessage({id: 'agents.system_bot.description', defaultMessage: 'Bettermost Native AI Agent'}) : botDescription}
                </Text>
                }
            </View>
        </View>
    );
};

export default DirectMessage;
