// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Button as ElementButton, type ButtonProps} from '@rneui/base';
import React, {useMemo, type ReactNode} from 'react';
import {type StyleProp, StyleSheet, Text, type TextStyle, View, type ViewStyle, type Insets} from 'react-native';

import CompassIcon, {type CompassIconName} from '@components/compass_icon';
import Loading from '@components/loading';
import {resolveSkin} from '@constants/skin_engine';
import {buttonBackgroundStyle, buttonTextStyle} from '@utils/buttonStyles';
import {skinFont} from '@utils/theme/chat_skin';

import ButtonMarkdownText from './button_markdown_text';

type Props = Omit<ButtonProps, 'size'> & {
    theme: Theme;
    backgroundStyle?: StyleProp<ViewStyle>;
    buttonContainerStyle?: StyleProp<ViewStyle>;
    textStyle?: StyleProp<TextStyle>;
    labelNumberOfLines?: number;
    size?: ButtonSize;
    emphasis?: ButtonEmphasis;
    testID?: string;
    onPress?: () => void;
    text: string;
    iconComponent?: ReactNode;
    disabled?: boolean;
    hitSlop?: Insets;
    isIconOnTheRight?: boolean;
    iconName?: CompassIconName;
    showLoader?: boolean;
    isInverted?: boolean;
    isDestructive?: boolean;
    renderLabelAsMarkdown?: boolean;
};

const styles = StyleSheet.create({
    container: {
        flexDirection: 'row',
        gap: 7,
        alignItems: 'center',
    },
});

const iconSizePerSize: Record<ButtonSize, number> = {
    xs: 14,
    s: 14,
    m: 18,
    lg: 22,
};

const Button = ({
    theme,
    backgroundStyle,
    buttonContainerStyle,
    textStyle,
    labelNumberOfLines = 1,
    accessibilityLabel,
    size = 'm',
    emphasis,
    onPress,
    text,
    testID,
    iconName,
    isIconOnTheRight = false,
    iconComponent,
    disabled,
    hitSlop,
    showLoader = false,
    isInverted = false,
    isDestructive = false,
    renderLabelAsMarkdown = false,
}: Props) => {
    const skin = resolveSkin(theme);
    let buttonType: ButtonType = 'default';
    if (isDestructive) {
        buttonType = 'destructive';
    } else if (isInverted) {
        buttonType = 'inverted';
    }

    const bgStyle = useMemo(() => [
        buttonBackgroundStyle(theme, size, emphasis, buttonType),
        skin && {borderRadius: skin.radius},
        backgroundStyle,
    ], [theme, skin, backgroundStyle, size, emphasis, buttonType]);

    const bgDisabledStyle = useMemo(() => [
        buttonBackgroundStyle(theme, size, emphasis, 'disabled'),
        skin && {borderRadius: skin.radius},
        backgroundStyle,
    ], [theme, skin, backgroundStyle, size, emphasis]);

    const txtStyle = useMemo(() => StyleSheet.flatten([
        buttonTextStyle(theme, size, emphasis, buttonType),
        skinFont(skin, true),
        textStyle,
    ]), [theme, skin, textStyle, size, emphasis, buttonType]);

    const txtDisabledStyle = useMemo(() => StyleSheet.flatten([
        buttonTextStyle(theme, size, emphasis, 'disabled'),
        skinFont(skin, true),
        textStyle,
    ]), [theme, skin, textStyle, size, emphasis]);

    const txtStyleToUse = disabled ? txtDisabledStyle : txtStyle;

    const loadingComponent = (
        <Loading
            color={txtStyleToUse.color}
            testID={`${testID}-loader`}
        />
    );

    let icon: ReactNode;

    if (iconComponent) {
        icon = iconComponent;
    } else if (iconName) {
        // We wrap the icon in a view to avoid it to follow text layout
        icon = (
            <View>
                <CompassIcon
                    name={iconName!}
                    size={iconSizePerSize[size]}
                    color={txtStyleToUse.color}
                    testID={`${testID}-icon`}
                />
            </View>
        );
    }

    const labelTestID = testID ? `${testID}-label` : undefined;

    const label = renderLabelAsMarkdown ? (
        <ButtonMarkdownText
            value={text}
            baseStyle={txtStyleToUse}
            theme={theme}
            testID={labelTestID}
        />
    ) : (
        <Text
            style={txtStyleToUse}
            numberOfLines={labelNumberOfLines}
            testID={labelTestID}
        >
            {text}
        </Text>
    );

    return (
        <ElementButton
            accessibilityLabel={accessibilityLabel}
            buttonStyle={bgStyle}
            containerStyle={buttonContainerStyle}
            disabledStyle={bgDisabledStyle}
            onPress={onPress}
            testID={testID}
            disabled={disabled}
            hitSlop={hitSlop}
        >
            <View
                style={styles.container}
                testID={`${testID}-text-container`}
            >
                {showLoader && !isIconOnTheRight && loadingComponent}
                {!isIconOnTheRight && icon}
                {label}
                {showLoader && isIconOnTheRight && loadingComponent}
                {isIconOnTheRight && icon}
            </View>
        </ElementButton>
    );
};

export default Button;
