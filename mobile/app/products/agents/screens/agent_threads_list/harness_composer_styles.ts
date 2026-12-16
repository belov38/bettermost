// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {TITLE_HEIGHT} from '@screens/bottom_sheet';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

export const ROW_HEIGHT = 56;

export const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 52,
        paddingHorizontal: 8,
    },
    iconButton: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerCenter: {
        flex: 1,
        alignItems: 'center',
    },
    selector: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minHeight: 44,
        paddingHorizontal: 8,
    },
    title: {
        flexShrink: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Body', 200, 'SemiBold'),
    },
    sheetTitle: {
        minHeight: TITLE_HEIGHT,
        color: theme.centerChannelColor,
        ...golosTypography('Heading', 300),
    },
    option: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: ROW_HEIGHT,
    },
    optionName: {
        flex: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Body', 200),
    },
    center: {
        flexGrow: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 24,
        paddingVertical: 16,
        gap: 12,
    },
    examples: {
        width: '100%',
        maxWidth: 460,
        marginTop: 8,
        gap: 8,
    },
    example: {
        flexDirection: 'row',
        gap: 12,
        minHeight: 50,
        alignItems: 'center',
        paddingVertical: 10,
        paddingHorizontal: 14,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.045),
        borderRadius: 14,
    },
    exampleLabel: {
        flex: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    greeting: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...golosTypography('Heading', 500, 'SemiBold'),
    },
    description: {
        maxWidth: 380,
        color: changeOpacity(theme.centerChannelColor, 0.76),
        textAlign: 'center',
        ...golosTypography('Body', 100),
    },
    action: {
        backgroundColor: theme.buttonBg,
        borderRadius: 24,
        paddingHorizontal: 20,
        paddingVertical: 12,
        minHeight: 44,
    },
    actionLabel: {
        color: theme.buttonColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    footer: {
        alignSelf: 'center',
        width: '100%',
        maxWidth: 680,
        paddingHorizontal: 16,
        paddingVertical: 10,
        gap: 8,
    },
    inputBar: {
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.065),
        borderRadius: 22,
        padding: 5,
    },
    tools: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    options: {
        flex: 1,
        flexDirection: 'row',
        gap: 6,
        alignItems: 'center',
        minHeight: 44,
        paddingHorizontal: 4,
    },
    optionsLabel: {
        flexShrink: 1,
        color: changeOpacity(theme.centerChannelColor, 0.78),
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    helper: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 6,
        gap: 12,
    },
    hint: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...golosTypography('Body', 75),
    },
    startOver: {
        minHeight: 44,
        justifyContent: 'center',
    },
    startOverLabel: {
        color: theme.linkColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    input: {
        minHeight: 44,
        maxHeight: 132,
        color: theme.centerChannelColor,
        paddingHorizontal: 12,
        paddingVertical: 10,
        ...golosTypography('Body', 100),
    },
    send: {
        width: 36,
        height: 36,
        margin: 4,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.buttonBg,
    },
    disabled: {
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.1),
    },
    pressed: {
        opacity: 0.72,
    },
    error: {
        color: theme.errorTextColor,
        ...golosTypography('Body', 100),
    },
}));
