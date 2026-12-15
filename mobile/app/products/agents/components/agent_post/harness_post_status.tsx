// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {defineMessages, type MessageDescriptor} from 'react-intl';

import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

const messages: Record<string, MessageDescriptor> = defineMessages({
    queued: {id: 'agents.threads_list.queued', defaultMessage: 'Queued'},
    provisioning_environment: {id: 'agents.threads_list.preparing', defaultMessage: 'Preparing workspace…'},
    running: {id: 'agents.threads_list.running', defaultMessage: 'Working…'},
    waiting_approval: {id: 'agents.harness.request.approval', defaultMessage: 'Approval required'},
    waiting_input: {id: 'agents.harness.request.user_input', defaultMessage: 'Agent needs your input'},
    interrupted: {id: 'agents.harness.post.interrupted', defaultMessage: 'Stopped'},
    failed: {id: 'agents.harness.post.failed', defaultMessage: 'Failed'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    label: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        marginBottom: 4,
        ...typography('Body', 75),
    },
    failed: {color: theme.errorTextColor},
}));

const HarnessPostStatus = ({status, postId}: {status: string; postId: string}) => {
    const styles = getStyleSheet(useTheme());
    const message = messages[status];
    if (!message) {
        return null;
    }

    return (
        <FormattedText
            {...message}
            style={[styles.label, status === 'failed' && styles.failed]}
            testID={`agents.harness.post_status.${postId}`}
        />
    );
};

export default HarnessPostStatus;
