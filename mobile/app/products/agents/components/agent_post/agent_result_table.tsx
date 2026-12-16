// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type ReactElement, type ReactNode, useMemo, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {PixelRatio, Platform, Pressable, ScrollView, StyleSheet, Text, type TextProps, View} from 'react-native';

import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {Screens} from '@constants';
import {useTheme} from '@context/theme';
import {useWindowDimensions} from '@hooks/device';
import {usePreventDoubleTap} from '@hooks/utils';
import {navigateToScreen} from '@screens/navigation';
import CallbackStore from '@store/callback_store';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import type {MarkdownTableCellProps} from '@components/markdown/markdown_table_cell';
import type {MarkdownTableRowProps} from '@components/markdown/markdown_table_row';

type Props = {
    children: ReactNode;
    numColumns: number;
};

type Row = ReactElement<MarkdownTableRowProps>;
type Cell = ReactElement<MarkdownTableCellProps>;

const PREVIEW_ROWS = 5;
const MIN_COLUMN_WIDTH = 124;
const FULL_COLUMN_WIDTH = 172;

const messages = defineMessages({
    open: {id: 'agents.table.open', defaultMessage: 'Open table'},
    openLabel: {id: 'agents.table.open_label', defaultMessage: 'Open the full table, {rows, plural, one {# row} other {# rows}}, {columns, plural, one {# column} other {# columns}}'},
    previous: {id: 'agents.table.previous', defaultMessage: 'Previous rows'},
    next: {id: 'agents.table.next', defaultMessage: 'Next rows'},
    range: {id: 'agents.table.range', defaultMessage: '{first}–{last} of {total}'},
    position: {id: 'agents.table.position', defaultMessage: '{first} of {total}'},
    column: {id: 'agents.table.column', defaultMessage: 'Column {number}'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        marginTop: 8,
        width: '100%',
    },
    group: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: changeOpacity(theme.centerChannelColor, 0.24),
        borderRadius: 10,
        overflow: 'hidden',
    },
    grid: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: changeOpacity(theme.centerChannelColor, 0.24),
    },
    record: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        gap: 3,
    },
    separator: {
        borderTopColor: changeOpacity(theme.centerChannelColor, 0.18),
        borderTopWidth: StyleSheet.hairlineWidth,
    },
    field: {flexDirection: 'row', gap: 12},
    stacked: {gap: 1},
    labelBox: {width: '32%'},
    valueBox: {flex: 1},
    inline: {flexDirection: 'row', flexWrap: 'wrap'},
    label: {color: changeOpacity(theme.centerChannelColor, 0.72), ...golosTypography('Body', 75)},
    first: {color: theme.centerChannelColor, ...golosTypography('Body', 100, 'SemiBold')},
    value: {color: theme.centerChannelColor, ...golosTypography('Body', 100)},
    footer: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        flexWrap: 'wrap',
        columnGap: 16,
    },
    pager: {flexDirection: 'row', alignItems: 'center', marginRight: 'auto'},
    pageButton: {width: 44, height: 44, alignItems: 'center', justifyContent: 'center'},
    range: {color: theme.centerChannelColor, ...golosTypography('Body', 75)},
    disabled: {opacity: 0.4},
    button: {minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1},
    link: {color: theme.linkColor, flexShrink: 1, ...golosTypography('Body', 75, 'SemiBold')},
    pressed: {opacity: 0.64},
}));

function cells(row: Row) {
    return React.Children.toArray(row.props.children) as Cell[];
}

// Keep Markdown links, inline formatting and managed-device text selection intact.
function content(cell: Cell | undefined, fallback: string, textStyle: TextProps['style']) {
    const children = cell?.props.children;
    if (!React.Children.count(children)) {
        return <Text style={textStyle}>{fallback}</Text>;
    }
    return React.Children.map(children, (child) => {
        if (React.isValidElement<TextProps>(child) && child.type === Text) {
            return React.cloneElement(child, {style: [child.props.style, textStyle]});
        }
        if (typeof child === 'string' || typeof child === 'number') {
            return <Text style={textStyle}>{child}</Text>;
        }
        return child;
    });
}

function Grid({rows, width}: {rows: Row[]; width?: number}) {
    const styles = getStyleSheet(useTheme());
    return (
        <View
            style={[styles.grid, width ? {width} : styles.group]}
            testID='agents.table.grid'
        >
            {rows.map((row, index) => React.cloneElement(row, {isFirstRow: index === 0, isLastRow: index === rows.length - 1}))}
        </View>
    );
}

function RecordRow({headers, row, first, stacked}: {headers: Cell[]; row: Row; first: boolean; stacked: boolean}) {
    const intl = useIntl();
    const styles = getStyleSheet(useTheme());
    const values = cells(row);
    const fieldCount = Math.max(headers.length, values.length);

    return (
        <View
            style={[styles.record, !first && styles.separator]}
            testID='agents.table.record'
        >
            {Array.from({length: fieldCount}, (_, index) => (
                <View
                    key={index}
                    style={stacked ? styles.stacked : styles.field}
                >
                    <View style={[styles.inline, !stacked && styles.labelBox]}>
                        {content(headers[index], intl.formatMessage(messages.column, {number: index + 1}), styles.label)}
                    </View>
                    <View style={[styles.inline, !stacked && styles.valueBox]}>
                        {content(values[index], '—', index ? styles.value : styles.first)}
                    </View>
                </View>
            ))}
        </View>
    );
}

export default function AgentResultTable({children, numColumns}: Props) {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const {width} = useWindowDimensions();
    const [containerWidth, setContainerWidth] = useState(0);
    const [requestedPage, setPage] = useState(0);
    const rows = useMemo(() => React.Children.toArray(children) as Row[], [children]);
    const scale = Math.max(1, PixelRatio.getFontScale());
    const available = (containerWidth || width - 32) / scale;
    const asRecords = rows.length > 1 && numColumns * MIN_COLUMN_WIDTH > available;

    // Keep the inline view bounded on Android, where enlarging a long post can
    // clip its footer. The full table always contains all rows and columns.
    const total = rows.length - 1;
    const perPage = asRecords ? Math.max(1, Math.min(PREVIEW_ROWS, Math.floor(20 / numColumns))) : PREVIEW_ROWS;
    const page = Math.max(0, Math.min(requestedPage, Math.ceil(total / perPage) - 1));
    const first = (page * perPage) + 1;
    const last = Math.min(total, first + (perPage - 1));
    const preview = [rows[0], ...rows.slice(first, last + 1)];

    const open = usePreventDoubleTap(() => {
        // The existing table screen handles horizontal scrolling on Android.
        // On iOS it provides a vertical scroll view sized to the safe viewport.
        const fullWidth = Math.max(width - 10, Math.ceil(FULL_COLUMN_WIDTH * scale * numColumns));
        const ios = Platform.OS === 'ios';
        const grid = (
            <Grid
                rows={rows}
                width={fullWidth}
            />
        );
        CallbackStore.setCallback(() => (ios ? <ScrollView horizontal={true}>{grid}</ScrollView> : grid));
        navigateToScreen(Screens.TABLE, {renderAsFlex: ios, width: fullWidth});
    });

    if (!rows.length) {
        return null;
    }
    const headers = cells(rows[0]);

    return (
        <View
            style={styles.container}
            onLayout={(event) => setContainerWidth(event.nativeEvent.layout.width)}
            testID='agents.table'
        >
            {asRecords ? (
                <View style={styles.group}>
                    {preview.slice(1).map((row, index) => (
                        <RecordRow
                            key={row.key ?? index}
                            headers={headers}
                            row={row}
                            first={index === 0}
                            stacked={available < 310}
                        />
                    ))}
                </View>
            ) : <Grid rows={preview}/>}
            <View style={styles.footer}>
                {total > perPage && (
                    <View style={styles.pager}>
                        <Pressable
                            accessibilityRole='button'
                            accessibilityLabel={intl.formatMessage(messages.previous)}
                            disabled={!page}
                            onPress={() => setPage(page - 1)}
                            style={({pressed}) => [styles.pageButton, !page && styles.disabled, pressed && styles.pressed]}
                            testID='agents.table.previous'
                        >
                            <CompassIcon
                                name='chevron-left'
                                size={20}
                                color={theme.linkColor}
                            />
                        </Pressable>
                        <Text
                            style={styles.range}
                            accessibilityLiveRegion='polite'
                        >
                            {intl.formatMessage(first === last ? messages.position : messages.range, {first, last, total})}
                        </Text>
                        <Pressable
                            accessibilityRole='button'
                            accessibilityLabel={intl.formatMessage(messages.next)}
                            disabled={last >= total}
                            onPress={() => setPage(page + 1)}
                            style={({pressed}) => [styles.pageButton, last >= total && styles.disabled, pressed && styles.pressed]}
                            testID='agents.table.next'
                        >
                            <CompassIcon
                                name='chevron-right'
                                size={20}
                                color={theme.linkColor}
                            />
                        </Pressable>
                    </View>
                )}
                <Pressable
                    accessibilityRole='button'
                    accessibilityLabel={intl.formatMessage(messages.openLabel, {rows: rows.length - 1, columns: numColumns})}
                    onPress={open}
                    style={({pressed}) => [styles.button, pressed && styles.pressed]}
                    testID='agents.table.open'
                >
                    <CompassIcon
                        name='arrow-expand'
                        size={16}
                        color={theme.linkColor}
                    />
                    <FormattedText
                        {...messages.open}
                        style={styles.link}
                    />
                </Pressable>
            </View>
        </View>
    );
}
