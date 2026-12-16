// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Pressable, View} from 'react-native';

import {useAgentConversation} from '@agents/screens/agent_conversation/context';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {golosFonts} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import {confirmRegenerate, useRegisterRegenerate} from './regenerate';

const messages = defineMessages({
    stop: {id: 'agents.controls.stop', defaultMessage: 'Stop Generating'},
    stopTask: {id: 'agents.controls.stop_task', defaultMessage: 'Stop task'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => {
    return {
        container: {
            flexDirection: 'row',
            gap: 8,
            marginTop: 8,
        },
        button: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
            borderRadius: 4,
            paddingVertical: 8,
            paddingHorizontal: 16,
            justifyContent: 'center',
        },
        buttonText: {
            color: changeOpacity(theme.centerChannelColor, 0.64),
            ...typography('Body', 75, 'SemiBold'),
        },
    };
});

interface ControlsBarProps {
    postId: string;
    currentUserId?: string;
    showStopButton: boolean;
    showRegenerateButton: boolean;
    onStop: () => void;
    onRegenerate: () => void;
}

/**
 * Controls bar for agent posts with stop and regenerate buttons
 */
const ControlsBar = ({
    postId,
    currentUserId,
    showStopButton,
    showRegenerateButton,
    onStop,
    onRegenerate,
}: ControlsBarProps) => {
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const intl = useIntl();

    const conversation = useAgentConversation();
    useRegisterRegenerate(postId, currentUserId, conversation && showRegenerateButton ? onRegenerate : undefined);

    const stopLabel = conversation ? messages.stopTask : messages.stop;
    const handleStop = usePreventDoubleTap(onStop);

    const handleRegenerate = usePreventDoubleTap(useCallback(() => {
        confirmRegenerate(intl, onRegenerate);
    }, [intl, onRegenerate]));

    if (conversation && !showStopButton) {
        return null;
    }

    return (
        <View style={styles.container}>
            {showStopButton && (
                <Pressable
                    accessibilityRole='button'
                    accessibilityLabel={intl.formatMessage(stopLabel)}
                    hitSlop={6}
                    onPress={handleStop}
                    style={({pressed}) => [styles.button, pressed && {opacity: 0.72}]}
                    testID='agents.controls_bar.stop_button'
                >
                    <CompassIcon
                        name='close-circle-outline'
                        size={12}
                        color={changeOpacity(theme.centerChannelColor, 0.64)}
                    />
                    <FormattedText
                        {...stopLabel}
                        style={[styles.buttonText, conversation && golosFonts.semiBold]}
                    />
                </Pressable>
            )}
            {showRegenerateButton && !conversation && (
                <Pressable
                    onPress={handleRegenerate}
                    style={({pressed}) => [styles.button, pressed && {opacity: 0.72}]}
                    testID='agents.controls_bar.regenerate_button'
                >
                    <CompassIcon
                        name='refresh'
                        size={12}
                        color={changeOpacity(theme.centerChannelColor, 0.64)}
                    />
                    <FormattedText
                        id='agents.controls.regenerate'
                        defaultMessage='Regenerate'
                        style={styles.buttonText}
                    />
                </Pressable>
            )}
        </View>
    );
};

export default ControlsBar;
