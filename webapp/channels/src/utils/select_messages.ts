// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {IntlShape} from 'react-intl';
import type {AriaGuidanceProps, AriaOnChangeProps, AriaOnFilterProps, AriaOnFocusProps, GroupBase} from 'react-select';

import {getIntl} from 'utils/i18n';

type SelectionChange = Pick<AriaOnChangeProps<unknown, boolean>, 'action' | 'label' | 'labels' | 'isDisabled'>;
type OptionFocus = Pick<AriaOnFocusProps<unknown, GroupBase<unknown>>, 'label' | 'context' | 'isAppleDevice' | 'isSelected' | 'isDisabled' | 'options' | 'focused' | 'selectValue'>;

// react-select supplies English defaults for its live region and empty states.
// Spread these defaults first so controls can still supply more specific copy.
export function getSelectMessages(formatMessage: IntlShape['formatMessage'] = getIntl().formatMessage) {
    const disabled = (item: string) => formatMessage({
        id: 'select.live.disabled',
        defaultMessage: '{item} is unavailable',
        description: 'Screen reader announces an unavailable dropdown option.',
    }, {item});
    const selected = (item: string) => formatMessage({
        id: 'select.live.selected',
        defaultMessage: 'Selected {item}',
        description: 'Screen reader announces the selected dropdown option or options.',
    }, {item});

    const ariaLiveMessages = {
        guidance: ({context, isSearchable}: AriaGuidanceProps) => {
            if (context === 'menu') {
                return formatMessage({
                    id: 'select.live.menu',
                    defaultMessage: 'Use the arrow keys to move, Enter to select, or Escape to close.',
                    description: 'Keyboard instructions announced when a dropdown opens.',
                });
            }
            if (context === 'value') {
                return formatMessage({
                    id: 'select.live.value',
                    defaultMessage: 'Use the left and right arrows to move between selected items. Press Backspace to remove one.',
                    description: 'Keyboard instructions for selected items in a multi-select.',
                });
            }
            return isSearchable ? formatMessage({
                id: 'select.live.search',
                defaultMessage: 'Type to filter options or press the down arrow to open the list.',
                description: 'Screen reader hint for a searchable dropdown.',
            }) : formatMessage({
                id: 'select.live.open',
                defaultMessage: 'Press the down arrow to open the list.',
                description: 'Screen reader hint for a dropdown without a search field.',
            });
        },
        onChange: ({action, label, labels, isDisabled}: SelectionChange) => {
            if (action === 'clear') {
                return formatMessage({id: 'select.live.cleared', defaultMessage: 'Selection cleared.', description: 'Screen reader confirms all selected items were removed.'});
            }
            const item = label || labels?.join(', ');
            if (!item) {
                return '';
            }
            if (isDisabled) {
                return disabled(item);
            }
            if (action === 'deselect-option' || action === 'remove-value' || action === 'pop-value') {
                return formatMessage({id: 'select.live.removed', defaultMessage: 'Removed {item}.', description: 'Screen reader announces an item removed from a selection.'}, {item});
            }
            return selected(item);
        },
        onFocus: ({label, isSelected, isDisabled, context, isAppleDevice, options, focused, selectValue}: OptionFocus) => {
            // Only Apple devices need a menu item announcement in the live
            // region. Other screen readers already follow aria-activedescendant.
            if (context === 'menu' && !isAppleDevice) {
                return '';
            }
            const items = context === 'menu' ? options : selectValue;
            const index = items.indexOf(focused);
            let name = label;
            if (isDisabled) {
                name = disabled(label);
            } else if (isSelected) {
                name = selected(label);
            }
            if (index < 0) {
                return name;
            }
            return formatMessage({
                id: 'select.live.position',
                defaultMessage: '{item}, {index} of {total}.',
                description: 'Position of a focused option in a dropdown or in the list of selected values.',
            }, {item: name, index: index + 1, total: items.length});
        },
        onFilter: ({resultsMessage, inputValue}: AriaOnFilterProps) => (inputValue ? formatMessage({
            id: 'select.live.filtered',
            defaultMessage: '{results} for “{query}”.',
            description: 'Screen reader announces a dropdown search. The results value is a localized count.',
        }, {results: resultsMessage, query: inputValue}) : resultsMessage),
    };

    return {
        ariaLiveMessages,
        screenReaderStatus: ({count}: {count: number}) => formatMessage({
            id: 'select.live.count',
            defaultMessage: '{count, plural, one {# result} other {# results}}',
            description: 'Number of matching dropdown options for screen readers.',
        }, {count}),
        noOptionsMessage: () => formatMessage({id: 'select.empty', defaultMessage: 'No options', description: 'Empty dropdown list.'}),
        loadingMessage: () => formatMessage({id: 'select.loading', defaultMessage: 'Loading…', description: 'Dropdown options are loading.'}),
        placeholder: formatMessage({id: 'select.placeholder', defaultMessage: 'Select…', description: 'Placeholder for an empty dropdown.'}),
    };
}

export function formatCreateLabel(value: string): string {
    return getIntl().formatMessage({
        id: 'select.create',
        defaultMessage: 'Create “{value}”',
        description: 'Dropdown option that creates a new value from the search text.',
    }, {value});
}
