// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {IntlShape} from 'react-intl';

import type {UserProfile} from '@mattermost/types/users';

export const SYSTEM_AGENT_BOT_USERNAME = 'bettermost-agent';

export function getBotDescription(user: UserProfile | undefined, formatMessage: IntlShape['formatMessage']): string {
    // The system bot is shared by everyone. Translate its stock description
    // for the viewer and preserve any custom description set on the server.
    if (user?.is_bot && user.username === SYSTEM_AGENT_BOT_USERNAME && user.bot_description === 'Bettermost Native AI Agent') {
        return formatMessage({
            id: 'agent_harness.bot.description',
            defaultMessage: 'Bettermost Native AI Agent',
            description: 'Default description of the built-in agent bot in direct messages and profile cards.',
        });
    }
    return user?.bot_description ?? '';
}
