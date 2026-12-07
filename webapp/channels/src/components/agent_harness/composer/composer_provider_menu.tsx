// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {useIntl} from 'react-intl';

import {
    CheckIcon,
    ChevronDownIcon,
    SettingsOutlineIcon,
} from '@mattermost/compass-icons/components';

import type {ComposerSelectOption} from './composer_select';

type Props = {
    fieldLabel: string;
    value: string;
    displayLabel: string;
    options: ComposerSelectOption[];
    onChange: (value: string) => void;
    onManageProviders?: () => void;
    leadingIcon?: React.ReactNode;
    disabled?: boolean;
    busy?: boolean;
    stacked?: boolean;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    testId?: string;
};

type FloatingStyle = {
    top?: number;
    bottom?: number;
    left: number;
    minWidth: number;
    maxWidth: number;
    maxHeight: number;
};

const VIEWPORT_MARGIN = 8;
const TRIGGER_GAP = 6;
const MIN_MENU_WIDTH = 180;
const MAX_MENU_WIDTH = 320;
const MAX_MENU_HEIGHT = 280;

const ComposerProviderMenu: React.FC<Props> = ({
    fieldLabel,
    value,
    displayLabel,
    options,
    onChange,
    onManageProviders,
    leadingIcon,
    disabled = false,
    busy = false,
    stacked = false,
    open,
    onOpenChange,
    testId,
}) => {
    const {formatMessage} = useIntl();
    const reactId = useId();
    const menuId = `composer-provider-menu-${reactId}`;
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);
    const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

    const hasManageItem = Boolean(onManageProviders);
    const totalItems = options.length + (hasManageItem ? 1 : 0);
    const manageIndex = options.length;

    const committedIndex = options.findIndex((opt) => opt.value === value);
    const [activeIndex, setActiveIndex] = useState<number>(committedIndex >= 0 ? committedIndex : 0);
    const [keyboardFocusVisible, setKeyboardFocusVisible] = useState(false);
    const [floatingStyle, setFloatingStyle] = useState<FloatingStyle | null>(null);

    useEffect(() => {
        if (totalItems > 0 && activeIndex >= totalItems) {
            setActiveIndex(totalItems - 1);
        }
    }, [totalItems, activeIndex]);

    useEffect(() => {
        if ((disabled || busy) && open) {
            onOpenChange(false);
        }
    }, [disabled, busy, open, onOpenChange]);

    const updateFloatingPosition = useCallback(() => {
        if (stacked || !open || !triggerRef.current || typeof window === 'undefined') {
            return;
        }
        const rect = triggerRef.current.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const maxWidth = Math.max(0, Math.min(MAX_MENU_WIDTH, vw - (VIEWPORT_MARGIN * 2)));
        const minWidth = Math.min(Math.max(rect.width, MIN_MENU_WIDTH), maxWidth);

        const measuredWidth = menuRef.current ?
            Math.min(Math.max(menuRef.current.offsetWidth, minWidth), maxWidth) :
            minWidth;
        const measuredHeight = menuRef.current ?
            menuRef.current.scrollHeight + 2 :
            Math.min(MAX_MENU_HEIGHT, (totalItems * 30) + 18);

        const clampedLeft = Math.max(
            VIEWPORT_MARGIN,
            Math.min(rect.left, vw - VIEWPORT_MARGIN - measuredWidth),
        );

        const spaceAbove = Math.max(0, rect.top - TRIGGER_GAP - VIEWPORT_MARGIN);
        const spaceBelow = Math.max(0, vh - rect.bottom - TRIGGER_GAP - VIEWPORT_MARGIN);
        const flipBelow = measuredHeight > spaceAbove && spaceBelow > spaceAbove;

        if (flipBelow) {
            setFloatingStyle({
                top: Math.round(rect.bottom + TRIGGER_GAP),
                left: Math.round(clampedLeft),
                minWidth: Math.round(minWidth),
                maxWidth: Math.round(maxWidth),
                maxHeight: Math.round(Math.max(60, Math.min(MAX_MENU_HEIGHT, spaceBelow))),
            });
        } else {
            setFloatingStyle({
                bottom: Math.round((vh - rect.top) + TRIGGER_GAP),
                left: Math.round(clampedLeft),
                minWidth: Math.round(minWidth),
                maxWidth: Math.round(maxWidth),
                maxHeight: Math.round(Math.max(60, Math.min(MAX_MENU_HEIGHT, spaceAbove))),
            });
        }
    }, [stacked, open, totalItems]);

    useLayoutEffect(() => {
        if (!open || stacked) {
            setFloatingStyle(null);
            return undefined;
        }
        updateFloatingPosition();
        const raf = window.requestAnimationFrame(updateFloatingPosition);
        window.addEventListener('resize', updateFloatingPosition);
        window.addEventListener('scroll', updateFloatingPosition, true);
        return () => {
            window.cancelAnimationFrame(raf);
            window.removeEventListener('resize', updateFloatingPosition);
            window.removeEventListener('scroll', updateFloatingPosition, true);
        };
    }, [open, stacked, updateFloatingPosition]);

    useEffect(() => {
        if (!open) {
            return;
        }
        const targetEl = itemRefs.current[activeIndex] ?? menuRef.current;
        targetEl?.focus({preventScroll: true});
    }, [open, activeIndex]);

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleOutsideMouseDown = (e: MouseEvent) => {
            const target = e.target as Node | null;
            if (!target) {
                return;
            }
            if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
                return;
            }
            onOpenChange(false);
        };
        document.addEventListener('mousedown', handleOutsideMouseDown);
        return () => {
            document.removeEventListener('mousedown', handleOutsideMouseDown);
        };
    }, [open, onOpenChange]);

    const selectProvider = useCallback((index: number) => {
        const option = options[index];
        if (!option) {
            return;
        }
        onOpenChange(false);
        triggerRef.current?.focus();
        if (option.value !== value) {
            onChange(option.value);
        }
    }, [options, value, onChange, onOpenChange]);

    const handleManageClick = useCallback(() => {
        onOpenChange(false);

        // Focus the trigger first so the Settings modal captures it as the return-focus target on close.
        triggerRef.current?.focus();
        onManageProviders?.();
    }, [onOpenChange, onManageProviders]);

    const openMenu = useCallback((viaKeyboard: boolean, initialIdx?: number) => {
        if (disabled || busy || totalItems === 0) {
            return;
        }
        const fallbackIdx = committedIndex >= 0 ? committedIndex : 0;
        setActiveIndex(initialIdx === undefined ? fallbackIdx : initialIdx);
        setKeyboardFocusVisible(viaKeyboard);
        onOpenChange(true);
    }, [disabled, busy, totalItems, committedIndex, onOpenChange]);

    const handleTriggerClick = () => {
        if (disabled || busy || totalItems === 0) {
            return;
        }
        if (open) {
            onOpenChange(false);
            triggerRef.current?.focus();
            return;
        }
        openMenu(false);
    };

    const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (disabled || busy || totalItems === 0) {
            return;
        }
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
            e.preventDefault();
            openMenu(true);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            openMenu(true, Math.max(0, totalItems - 1));
        }
    };

    const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onOpenChange(false);
            triggerRef.current?.focus();
            return;
        }
        if (e.key === 'Tab') {
            triggerRef.current?.focus({preventScroll: true});
            onOpenChange(false);
            return;
        }
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setKeyboardFocusVisible(true);
            setActiveIndex((prev) => (prev + 1 < totalItems ? prev + 1 : 0));
            return;
        }
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            setKeyboardFocusVisible(true);
            setActiveIndex((prev) => (prev - 1 >= 0 ? prev - 1 : Math.max(0, totalItems - 1)));
            return;
        }
        if (e.key === 'Home') {
            e.preventDefault();
            setKeyboardFocusVisible(true);
            setActiveIndex(0);
            return;
        }
        if (e.key === 'End') {
            e.preventDefault();
            setKeyboardFocusVisible(true);
            setActiveIndex(Math.max(0, totalItems - 1));
            return;
        }
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (hasManageItem && activeIndex === manageIndex) {
                handleManageClick();
            } else {
                selectProvider(activeIndex);
            }
        }
    };

    const manageLabel = formatMessage({
        id: 'agent_harness.composer.manage_providers',
        defaultMessage: 'Manage providers…',
    });

    const menuContent = (
        <div
            ref={menuRef}
            id={menuId}
            role='menu'
            aria-label={fieldLabel}
            className={classNames('AgentComposer__menu', {
                'AgentComposer__menu--inline': stacked,
                'AgentComposer__menu--floating': !stacked,
            })}
            style={!stacked && floatingStyle ? {
                top: floatingStyle.top,
                bottom: floatingStyle.bottom,
                left: floatingStyle.left,
                minWidth: floatingStyle.minWidth,
                maxWidth: floatingStyle.maxWidth,
                maxHeight: floatingStyle.maxHeight,
            } : undefined}
            onKeyDown={handleMenuKeyDown}
            data-testid={testId ? `${testId}-menu` : undefined}
        >
            {options.map((opt, index) => {
                const isChecked = opt.value === value;
                const isActive = index === activeIndex;
                return (
                    <button
                        key={opt.value}
                        ref={(el) => {
                            itemRefs.current[index] = el;
                        }}
                        type='button'
                        role='menuitemradio'
                        aria-checked={isChecked}
                        tabIndex={isActive ? 0 : -1}
                        className={classNames('AgentComposer__menuOption AgentComposer__menuBtn', {
                            'AgentComposer__menuOption--selected': isChecked,
                            'AgentComposer__menuOption--active': isActive && keyboardFocusVisible,
                        })}
                        onMouseEnter={() => {
                            setKeyboardFocusVisible(false);
                            setActiveIndex(index);
                        }}
                        onMouseDown={(e) => {
                            e.preventDefault();
                        }}
                        onClick={() => selectProvider(index)}
                        data-value={opt.value}
                        data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                    >
                        {opt.icon && (
                            <span
                                className='AgentComposer__menuOptionIcon'
                                aria-hidden='true'
                            >
                                {opt.icon}
                            </span>
                        )}
                        <span className='AgentComposer__menuOptionLabel'>{opt.label}</span>
                        <span
                            className='AgentComposer__menuOptionCheck'
                            aria-hidden='true'
                        >
                            {isChecked && <CheckIcon size={14}/>}
                        </span>
                    </button>
                );
            })}

            {hasManageItem && (
                <>
                    {options.length > 0 && (
                        <div
                            role='separator'
                            className='AgentComposer__menuSeparator'
                        />
                    )}
                    <button
                        ref={(el) => {
                            itemRefs.current[manageIndex] = el;
                        }}
                        type='button'
                        role='menuitem'
                        tabIndex={activeIndex === manageIndex ? 0 : -1}
                        className={classNames('AgentComposer__menuOption AgentComposer__menuBtn AgentComposer__menuOption--action', {
                            'AgentComposer__menuOption--active': activeIndex === manageIndex && keyboardFocusVisible,
                        })}
                        onMouseEnter={() => {
                            setKeyboardFocusVisible(false);
                            setActiveIndex(manageIndex);
                        }}
                        onMouseDown={(e) => {
                            e.preventDefault();
                        }}
                        onClick={handleManageClick}
                        data-testid={testId ? `${testId}-manage` : 'agent-composer-manage-providers'}
                    >
                        <span
                            className='AgentComposer__menuOptionIcon'
                            aria-hidden='true'
                        >
                            <SettingsOutlineIcon size={14}/>
                        </span>
                        <span className='AgentComposer__menuOptionLabel'>{manageLabel}</span>
                        <span
                            className='AgentComposer__menuOptionCheck'
                            aria-hidden='true'
                        />
                    </button>
                </>
            )}
        </div>
    );

    let renderedMenu: React.ReactNode = null;
    if (open) {
        if (stacked || typeof document === 'undefined') {
            renderedMenu = menuContent;
        } else {
            renderedMenu = createPortal(menuContent, document.body);
        }
    }

    return (
        <div
            className={classNames('AgentComposer__selectField', {
                'AgentComposer__selectField--stacked': stacked,
            })}
        >
            <button
                ref={triggerRef}
                type='button'
                className={classNames('AgentComposer__control AgentComposer__selectTrigger', {
                    'AgentComposer__control--open': open,
                    'AgentComposer__control--stacked': stacked,
                })}
                disabled={disabled || totalItems === 0}
                aria-disabled={busy || undefined}
                aria-haspopup='menu'
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                aria-label={`${fieldLabel}: ${displayLabel}`}
                onClick={handleTriggerClick}
                onKeyDown={handleTriggerKeyDown}
                data-value={value}
                data-testid={testId}
            >
                {leadingIcon && (
                    <span
                        className='AgentComposer__controlIcon'
                        aria-hidden='true'
                    >
                        {leadingIcon}
                    </span>
                )}
                <span className='AgentComposer__controlLabel'>{displayLabel}</span>
                <ChevronDownIcon
                    size={13}
                    className='AgentComposer__chevron'
                    aria-hidden='true'
                />
            </button>
            {renderedMenu}
        </div>
    );
};

export default ComposerProviderMenu;
