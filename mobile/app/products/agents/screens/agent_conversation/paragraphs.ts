// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentTurnItem} from '@agents/types';

// The server can concatenate the progress message and final answer into a
// single Markdown string. Only insert breaks at known, completed item edges.
export function separateAgentMessages(text: string, items?: AgentTurnItem[]): string {
    if (!items || items.length < 2) {
        return text;
    }
    const messages = items.filter((item) => item.kind === 'text' && item.status === 'completed').
        map((item) => item.payload?.text).
        filter((value): value is string => typeof value === 'string' && Boolean(value));

    if (messages.length < 2 || messages.join('') !== text) {
        return text;
    }
    return messages.map((message, index) => {
        const previous = messages[index - 1];
        if (previous && /[.!?…]$/u.test(previous) && message[0] !== message[0].toLowerCase()) {
            return '\n\n' + message;
        }
        return message;
    }).join('');
}
