// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useState} from 'react';
import {useIntl} from 'react-intl';
import ReactSelect from 'react-select';
import type {ActionMeta, MultiValue, PropsValue, SingleValue} from 'react-select';

import './SelectSetting.scss';

type Option = {value: string; label: string};

type IsMulti = {
    isMulti: true;
    value: string[];
    onSave: (key: string, value: string[]) => void;
} | {
    isMulti: false;
    value: string;
    onSave: (key: string, value: string) => void;
}
type Props = IsMulti & {
    id: string;
    label: React.ReactNode;
    options: Option[];
    subLabel?: React.ReactNode;
    placeholder?: React.ReactNode;
    bottomBorder?: boolean;
};

function valueToOption(value: string | string[], options: Option[]): PropsValue<Option> {
    if (Array.isArray(value)) {
        return value.map((v) => options.find((o) => o.value === v)!);
    }

    return options.find((o) => o.value === value)!;
}

export default function SelectSetting({
    id,
    onSave,
    label,
    options,
    isMulti,
    subLabel,
    bottomBorder,
    value: propValue,
    placeholder,
}: Props) {
    const {formatMessage, locale} = useIntl();

    // Selection survives a language change, but the translated labels in
    // options change. Keep only the keys while saving the preference.
    const [value, setValue] = useState(propValue);

    const save = (newValue: PropsValue<Option>, actionMeta: ActionMeta<Option>) => {
        if (isMulti) {
            let values = Array.isArray(value) ? value : [];
            switch (actionMeta.action) {
            case 'select-option':
                values = [...(newValue as MultiValue<Option>).map((v) => v.value)];
                break;
            case 'remove-value':
                values = values.filter((v) => v !== actionMeta.removedValue.value);
                break;
            case 'clear':
                values = [];
                break;
            }

            onSave(id, values);
            setValue(values);
        } else {
            const singleValue = newValue as SingleValue<Option>;
            if (!singleValue) {
                return;
            }
            onSave(id, singleValue.value);
            setValue(singleValue.value);
        }
    };

    return (
        <div className={classNames('SelectSetting', {'SelectSetting-bottomBorder': bottomBorder})}>
            <h3
                id={`selectSettingLabel_${id}`}
                className='SelectSetting__heading'
            >
                {label}
            </h3>
            {subLabel && <div className='SelectSetting__label'>
                {subLabel}
            </div>}
            <ReactSelect
                key={locale}
                inputId={`selectSetting_${id}`}
                aria-labelledby={`selectSettingLabel_${id}`}
                noOptionsMessage={() => formatMessage({id: 'renderer.components.selectSetting.empty', defaultMessage: 'No matching languages'})}
                screenReaderStatus={({count}) => formatMessage({
                    id: 'renderer.components.selectSetting.count',
                    defaultMessage: '{count, plural, one {# language} other {# languages}}',
                }, {count})}
                ariaLiveMessages={{
                    guidance: ({context}) => {
                        if (context === 'menu') {
                            return formatMessage({id: 'renderer.components.selectSetting.menu', defaultMessage: 'Use the arrow keys to move, Enter to select, or Escape to close.'});
                        }
                        if (context === 'value') {
                            return formatMessage({id: 'renderer.components.selectSetting.value', defaultMessage: 'Use the left and right arrows to move between selected languages. Press Backspace to remove one.'});
                        }
                        return formatMessage({id: 'renderer.components.selectSetting.search', defaultMessage: 'Type to search for a language or press the down arrow to open the list.'});
                    },
                    onChange: ({action, label: item, labels}) => {
                        if (action === 'clear') {
                            return formatMessage({id: 'renderer.components.selectSetting.cleared', defaultMessage: 'Selection cleared.'});
                        }
                        if (action === 'remove-value' || action === 'pop-value' || action === 'deselect-option') {
                            return formatMessage({id: 'renderer.components.selectSetting.removed', defaultMessage: 'Removed {language}.'}, {language: item});
                        }
                        const language = item || labels?.join(', ');
                        return language ? formatMessage({id: 'renderer.components.selectSetting.selected', defaultMessage: 'Selected {language}.'}, {language}) : '';
                    },
                    onFocus: ({context, isAppleDevice, label: item, options: items, selectValue, focused}) => {
                        if (context === 'menu' && !isAppleDevice) {
                            return '';
                        }
                        const list = context === 'menu' ? items : selectValue;
                        return formatMessage({
                            id: 'renderer.components.selectSetting.position',
                            defaultMessage: '{language}, {index} of {total}.',
                        }, {language: item, index: list.indexOf(focused) + 1, total: list.length});
                    },
                    onFilter: ({resultsMessage}) => resultsMessage,
                }}
                className='SelectSetting__select'
                classNamePrefix='SelectSetting__select'
                options={options}
                onChange={save}
                isMulti={isMulti}
                value={valueToOption(value, options)}
                menuPosition='fixed'
                placeholder={placeholder}
            />
        </div>
    );
}
