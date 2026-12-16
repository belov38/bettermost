// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import React, {useState} from 'react';
import {useIntl} from 'react-intl';
import {Modal, Pressable, ScrollView, Text, View} from 'react-native';
import {SafeAreaProvider, SafeAreaView} from 'react-native-safe-area-context';

import CompassIcon from '@components/compass_icon';
import {useTheme} from '@context/theme';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import {formatActionDetails} from './action_summary';

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    button: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 44,
    },
    label: {
        color: theme.linkColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    panel: {flex: 1, backgroundColor: theme.centerChannelBg},
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 16,
        paddingHorizontal: 16,
        paddingVertical: 8,
    },
    title: {flex: 1, color: theme.centerChannelColor, ...golosTypography('Heading', 300)},
    close: {width: 44, height: 44, justifyContent: 'center', alignItems: 'center'},
    scroll: {padding: 16},
    details: {
        padding: 12,
        color: theme.centerChannelColor,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.05),
        borderRadius: 10,
        ...golosTypography('Body', 75),
    },
    pressed: {opacity: 0.72},
}));

const ActionDetails = ({payload, testID}: {payload?: Record<string, unknown>; testID: string}) => {
    const [expanded, setExpanded] = useState(false);
    const theme = useTheme();
    const canCopy = useManagedConfig<ManagedConfig>()?.copyAndPasteProtection !== 'true';
    const intl = useIntl();
    const styles = getStyleSheet(theme);
    const label = intl.formatMessage({id: 'agents.action.details', defaultMessage: 'Technical details'});
    const close = () => setExpanded(false);
    if (!payload || !Object.keys(payload).length) {
        return null;
    }

    return (
        <View>
            <Pressable
                accessibilityRole='button'
                accessibilityLabel={label}
                accessibilityState={{expanded}}
                onPress={() => setExpanded(true)}
                style={({pressed}) => [styles.button, pressed && styles.pressed]}
                testID={testID}
            >
                <Text style={styles.label}>{label}</Text>
                <CompassIcon
                    name='chevron-right'
                    size={16}
                    color={theme.linkColor}
                />
            </Pressable>
            {expanded && (
                <Modal
                    animationType='slide'
                    presentationStyle='pageSheet'
                    onRequestClose={close}
                >
                    <SafeAreaProvider>
                        <SafeAreaView style={styles.panel}>
                            <View style={styles.header}>
                                <Text
                                    style={styles.title}
                                    accessibilityRole='header'
                                >
                                    {label}
                                </Text>
                                <Pressable
                                    accessibilityRole='button'
                                    accessibilityLabel={intl.formatMessage({id: 'agents.action.close', defaultMessage: 'Close'})}
                                    onPress={close}
                                    style={({pressed}) => [styles.close, pressed && styles.pressed]}
                                    testID={`${testID}.close`}
                                >
                                    <CompassIcon
                                        name='close'
                                        size={22}
                                        color={theme.centerChannelColor}
                                    />
                                </Pressable>
                            </View>
                            <ScrollView contentContainerStyle={styles.scroll}>
                                <Text
                                    selectable={canCopy}
                                    style={styles.details}
                                    testID={`${testID}.body`}
                                >
                                    {formatActionDetails(payload)}
                                </Text>
                            </ScrollView>
                        </SafeAreaView>
                    </SafeAreaProvider>
                </Modal>
            )}
        </View>
    );
};

export default ActionDetails;
