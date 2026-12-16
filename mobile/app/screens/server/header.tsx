// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {View} from 'react-native';

import FormattedText from '@components/formatted_text';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

type Props = {
    additionalServer: boolean;
    showPersonalQr: boolean;
    theme: Theme;
};

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    textContainer: {
        marginBottom: 20,
        maxWidth: 600,
        width: '100%',
        paddingHorizontal: 24,
    },
    connect: {
        color: theme.centerChannelColor,
        marginTop: 20,
        marginBottom: 10,
        ...golosTypography('Heading', 700, 'SemiBold'),
    },
    description: {
        color: changeOpacity(theme.centerChannelColor, 0.76),
        ...golosTypography('Body', 100),
    },
}));

const ServerHeader = ({additionalServer, showPersonalQr, theme}: Props) => {
    const styles = getStyleSheet(theme);

    let title;
    if (additionalServer) {
        title = (
            <FormattedText
                defaultMessage='Add a server'
                id='servers.create_button'
                style={styles.connect}
                testID='server_header.title.add_server'
            />
        );
    } else {
        title = (
            <FormattedText
                defaultMessage='Sign in to Bettermost'
                id='servers.sign_in.title'
                style={styles.connect}
                testID='server_header.title.connect_to_server'
            />
        );
    }

    return (
        <View style={styles.textContainer}>
            {title}
            {showPersonalQr ? (
                <FormattedText
                    defaultMessage='On your computer, open your Bettermost profile menu. Select “Sign in on your phone”, then “Show my sign-in code”.'
                    id='servers.sign_in.instructions'
                    style={styles.description}
                    testID='server_header.description'
                />
            ) : (
                <FormattedText
                    defaultMessage='Connect to your organization’s server, then sign in with your account.'
                    id='servers.sign_in.managed'
                    style={styles.description}
                    testID='server_header.description'
                />
            )}
        </View>
    );
};

export default ServerHeader;
