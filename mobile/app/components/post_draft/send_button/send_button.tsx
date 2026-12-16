// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useMemo, useRef, useState} from 'react';
import {useIntl} from 'react-intl';
import {View} from 'react-native';
import Tooltip from 'react-native-walkthrough-tooltip';

import {storeScheduledPostTutorial} from '@actions/app/global';
import CompassIcon from '@components/compass_icon';
import ScheduledPostTooltip from '@components/post_draft/send_button/scheduled_post_tooltip';
import TouchableWithFeedback from '@components/touchable_with_feedback';
import {resolveSkin} from '@constants/skin_engine';
import {staticStyles} from '@constants/tooltip';
import {useTheme} from '@context/theme';
import useDidMount from '@hooks/did_mount';
import {usePreventDoubleTap} from '@hooks/utils';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

type Props = {
    testID: string;
    disabled: boolean;
    compact?: boolean;
    sendMessage: () => void;
    showScheduledPostOptions: () => void;
    scheduledPostFeatureTooltipWatched: boolean;
    scheduledPostEnabled: boolean;
}

const getStyleSheet = makeStyleSheetFromTheme((theme) => {
    const skin = resolveSkin(theme);
    return {
        compactButtonContainer: {
            padding: 4,
        },
        compactButton: {
            borderRadius: skin?.radius ?? 18,
            height: 36,
            width: 36,
        },
        disabledCompactButton: {
            backgroundColor: changeOpacity(theme.centerChannelColor, 0.1),
        },
        disableButton: {
            backgroundColor: changeOpacity(theme.buttonBg, 0.3),
        },
        sendButtonContainer: {
            justifyContent: 'flex-end',
            paddingRight: 8,
        },
        sendButton: {
            backgroundColor: theme.buttonBg,
            borderRadius: skin?.radius ?? 4,
            height: 32,
            width: 80,
            alignItems: 'center',
            justifyContent: 'center',
        },
        scheduledPostTooltipStyle: {
            shadowColor: '#000',
            shadowOffset: {width: 0, height: 2},
            shadowRadius: 2,
            shadowOpacity: 0.16,
            elevation: 24,
        },
    };
});

const SendButton: React.FC<Props> = ({
    testID,
    disabled,
    compact = false,
    sendMessage,
    showScheduledPostOptions,
    scheduledPostFeatureTooltipWatched,
    scheduledPostEnabled,
}: Props) => {
    const theme = useTheme();
    const intl = useIntl();
    const sendButtonTestID = `${testID}.send.button` + (disabled ? '.disabled' : '');
    const style = getStyleSheet(theme);

    const [scheduledPostTooltipVisible, setScheduledPostTooltipVisible] = useState(false);
    const idleCallbackHandle = useRef<number | undefined>(undefined);

    useDidMount(() => {
        if (!scheduledPostFeatureTooltipWatched && scheduledPostEnabled) {
            idleCallbackHandle.current = requestIdleCallback(() => {
                setScheduledPostTooltipVisible(true);
            });
        }
        return () => {
            if (idleCallbackHandle.current !== undefined) {
                cancelIdleCallback(idleCallbackHandle.current);
            }
        };
    });

    const onCloseScheduledPostTooltip = useCallback(() => {
        setScheduledPostTooltipVisible(false);
        storeScheduledPostTutorial();
    }, []);

    const viewStyle = useMemo(() => [
        style.sendButton,
        compact && style.compactButton,
        disabled && (compact ? style.disabledCompactButton : style.disableButton),
    ], [compact, disabled, style]);

    const disabledColor = compact ? changeOpacity(theme.centerChannelColor, 0.56) : changeOpacity(theme.buttonColor, 0.5);
    const buttonColor = disabled ? disabledColor : theme.buttonColor;

    const sendMessageWithDoubleTapPrevention = usePreventDoubleTap(sendMessage);

    return (
        <TouchableWithFeedback
            accessibilityLabel={intl.formatMessage({id: 'send_message.confirm.send', defaultMessage: 'Send'})}
            accessibilityRole='button'
            testID={sendButtonTestID}
            onPress={sendMessageWithDoubleTapPrevention}
            style={compact ? style.compactButtonContainer : style.sendButtonContainer}
            type={'opacity'}
            disabled={disabled}
            onLongPress={scheduledPostEnabled ? showScheduledPostOptions : undefined}
        >
            <Tooltip
                isVisible={scheduledPostTooltipVisible}
                placement='top'
                content={<ScheduledPostTooltip onClose={onCloseScheduledPostTooltip}/>}
                onClose={onCloseScheduledPostTooltip}
                contentStyle={staticStyles.tooltipContent}
                tooltipStyle={style.scheduledPostTooltipStyle}
            >
                <View style={viewStyle}>
                    <CompassIcon
                        name={compact ? 'arrow-up' : 'send'}
                        size={compact ? 22 : 24}
                        color={buttonColor}
                    />
                </View>
            </Tooltip>
        </TouchableWithFeedback>
    );
};

export default SendButton;
