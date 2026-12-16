// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

import {CheckIcon, ChevronDownIcon} from '@mattermost/compass-icons/components';

export type ComposerSelectOption = {
    value: string;
    label: string;
    icon?: React.ReactNode;
    description?: string;
};

type Props = {
    fieldLabel: string;
    value: string;
    displayLabel: string;
    options: ComposerSelectOption[];
    onChange: (value: string) => void;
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
const MIN_MENU_WIDTH = 160;
const MAX_MENU_WIDTH = 320;
const MAX_MENU_HEIGHT = 280;
const TYPEAHEAD_RESET_MS = 500;

const ComposerSelect: React.FC<Props> = ({
    fieldLabel,
    value,
    displayLabel,
    options,
    onChange,
    leadingIcon,
    disabled = false,
    busy = false,
    stacked = false,
    open,
    onOpenChange,
    testId,
}) => {
    const reactId = useId();
    const listboxId = `composer-listbox-${reactId}`;
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const listboxRef = useRef<HTMLDivElement | null>(null);
    const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
    const typeaheadBufferRef = useRef('');
    const typeaheadTimerRef = useRef<number | null>(null);

    const committedIndex = options.findIndex((opt) => opt.value === value);
    const [activeIndex, setActiveIndex] = useState<number>(committedIndex >= 0 ? committedIndex : 0);
    const [keyboardFocusVisible, setKeyboardFocusVisible] = useState(false);
    const [floatingStyle, setFloatingStyle] = useState<FloatingStyle | null>(null);

    // Sync activeIndex to committed selection whenever the menu opens or value changes while closed.
    useEffect(() => {
        if (open) {
            const idx = options.findIndex((opt) => opt.value === value);
            setActiveIndex(idx >= 0 ? idx : 0);
        }
    }, [open, options, value]);

    // Clear typeahead timer on unmount.
    useEffect(() => {
        return () => {
            if (typeaheadTimerRef.current !== null) {
                window.clearTimeout(typeaheadTimerRef.current);
            }
        };
    }, []);

    // Close menu automatically if control becomes disabled or busy.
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

        const measuredWidth = listboxRef.current ?
            Math.min(Math.max(listboxRef.current.offsetWidth, minWidth), maxWidth) :
            minWidth;
        const measuredHeight = listboxRef.current ?
            listboxRef.current.scrollHeight + 2 :
            Math.min(MAX_MENU_HEIGHT, (options.length * 30) + 10);

        const clampedLeft = Math.max(
            VIEWPORT_MARGIN,
            Math.min(rect.left, vw - VIEWPORT_MARGIN - measuredWidth),
        );

        const spaceAbove = Math.max(0, rect.top - TRIGGER_GAP - VIEWPORT_MARGIN);
        const spaceBelow = Math.max(0, vh - rect.bottom - TRIGGER_GAP - VIEWPORT_MARGIN);

        // Open 6px above trigger by default; flip below only if list cannot fit above AND below has more space.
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
    }, [stacked, open, options.length]);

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

    // Move focus into the listbox when opening.
    useEffect(() => {
        if (open) {
            listboxRef.current?.focus({preventScroll: true});
        }
    }, [open]);

    // Ensure active option stays scrolled into view inside the listbox.
    useEffect(() => {
        if (!open) {
            return;
        }
        const optEl = optionRefs.current[activeIndex];
        if (optEl && typeof optEl.scrollIntoView === 'function') {
            optEl.scrollIntoView({block: 'nearest'});
        }
    }, [open, activeIndex]);

    // Dismiss on outside mousedown while keeping destination focus intact.
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleOutsideMouseDown = (e: MouseEvent) => {
            const target = e.target as Node | null;
            if (!target) {
                return;
            }
            if (triggerRef.current?.contains(target) || listboxRef.current?.contains(target)) {
                return;
            }
            onOpenChange(false);
        };
        document.addEventListener('mousedown', handleOutsideMouseDown);
        return () => {
            document.removeEventListener('mousedown', handleOutsideMouseDown);
        };
    }, [open, onOpenChange]);

    const commitOption = useCallback((index: number) => {
        const option = options[index];
        if (!option) {
            return;
        }
        onOpenChange(false);
        onChange(option.value);
        triggerRef.current?.focus();
    }, [options, onChange, onOpenChange]);

    const openMenuAtCommitted = useCallback((viaKeyboard: boolean) => {
        if (disabled || busy || options.length === 0) {
            return;
        }
        const idx = options.findIndex((opt) => opt.value === value);
        setActiveIndex(idx >= 0 ? idx : 0);
        setKeyboardFocusVisible(viaKeyboard);
        onOpenChange(true);
    }, [disabled, busy, options, value, onOpenChange]);

    const handleTriggerClick = () => {
        if (disabled || busy || options.length === 0) {
            return;
        }
        if (open) {
            onOpenChange(false);
            triggerRef.current?.focus();
            return;
        }
        openMenuAtCommitted(false);
    };

    const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (disabled || busy || options.length === 0) {
            return;
        }
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (open) {
                setKeyboardFocusVisible(true);
                listboxRef.current?.focus({preventScroll: true});
            } else {
                openMenuAtCommitted(true);
            }
        }
    };

    const handleListboxKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onOpenChange(false);
            triggerRef.current?.focus();
            return;
        }
        if (e.key === 'Tab') {
            // Move focus back to the trigger synchronously before default Tab traversal so logical
            // tab order continues cleanly even when the floating listbox is portaled to document.body.
            triggerRef.current?.focus({preventScroll: true});
            onOpenChange(false);
            return;
        }
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setKeyboardFocusVisible(true);
            setActiveIndex((prev) => (prev + 1 < options.length ? prev + 1 : 0));
            return;
        }
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            setKeyboardFocusVisible(true);
            setActiveIndex((prev) => (prev - 1 >= 0 ? prev - 1 : Math.max(0, options.length - 1)));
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
            setActiveIndex(Math.max(0, options.length - 1));
            return;
        }
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            commitOption(activeIndex);
            return;
        }

        // Typeahead matching on printable single characters.
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            const nextBuffer = (typeaheadBufferRef.current + e.key).toLowerCase();
            typeaheadBufferRef.current = nextBuffer;
            if (typeaheadTimerRef.current !== null) {
                window.clearTimeout(typeaheadTimerRef.current);
            }
            typeaheadTimerRef.current = window.setTimeout(() => {
                typeaheadBufferRef.current = '';
                typeaheadTimerRef.current = null;
            }, TYPEAHEAD_RESET_MS);

            const matchFrom = (start: number, prefix: string): number => {
                for (let offset = 0; offset < options.length; offset++) {
                    const idx = (start + offset) % options.length;
                    if (options[idx].label.toLowerCase().startsWith(prefix)) {
                        return idx;
                    }
                }
                return -1;
            };

            let matched = matchFrom(activeIndex, nextBuffer);
            if (matched < 0 && nextBuffer.length > 1) {
                matched = matchFrom((activeIndex + 1) % Math.max(1, options.length), e.key.toLowerCase());
            }
            if (matched >= 0) {
                setKeyboardFocusVisible(true);
                setActiveIndex(matched);
            }
        }
    };

    const getOptionId = (index: number) => `${listboxId}-opt-${index}`;
    const activeOptionId = open && options[activeIndex] ? getOptionId(activeIndex) : undefined;

    const listboxContent = (
        <div
            ref={listboxRef}
            id={listboxId}
            role='listbox'
            tabIndex={-1}
            aria-label={fieldLabel}
            aria-activedescendant={activeOptionId}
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
            onKeyDown={handleListboxKeyDown}
            data-testid={testId ? `${testId}-listbox` : undefined}
        >
            {options.map((opt, index) => {
                const isSelected = opt.value === value;
                const isActive = index === activeIndex;
                return (
                    <div
                        key={opt.value || '__empty__'}
                        ref={(el) => {
                            optionRefs.current[index] = el;
                        }}
                        id={getOptionId(index)}
                        role='option'
                        aria-selected={isSelected}
                        className={classNames('AgentComposer__menuOption', {
                            'AgentComposer__menuOption--selected': isSelected,
                            'AgentComposer__menuOption--active': isActive && keyboardFocusVisible,
                        })}
                        onMouseEnter={() => {
                            setKeyboardFocusVisible(false);
                            setActiveIndex(index);
                        }}
                        onMouseDown={(e) => {
                            // Prevent focus jump before commit so outside-click or blur handlers stay clean.
                            e.preventDefault();
                        }}
                        onClick={() => commitOption(index)}
                        data-value={opt.value}
                        data-testid={testId ? `${testId}-option-${opt.value || 'auto'}` : undefined}
                    >
                        {opt.icon && (
                            <span
                                className='AgentComposer__menuOptionIcon'
                                aria-hidden='true'
                            >
                                {opt.icon}
                            </span>
                        )}
                        <span className='AgentComposer__menuOptionLabel'>
                            {opt.label}
                            {opt.description && (
                                <span className='AgentComposer__optionDescription'>{opt.description}</span>
                            )}
                        </span>
                        <span
                            className='AgentComposer__menuOptionCheck'
                            aria-hidden='true'
                        >
                            {isSelected && <CheckIcon size={14}/>}
                        </span>
                    </div>
                );
            })}
        </div>
    );

    let renderedMenu: React.ReactNode = null;
    if (open) {
        if (stacked || typeof document === 'undefined') {
            renderedMenu = listboxContent;
        } else {
            renderedMenu = createPortal(listboxContent, document.body);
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
                disabled={disabled}
                aria-disabled={busy || undefined}
                aria-label={`${fieldLabel}: ${displayLabel}`}
                aria-haspopup='listbox'
                aria-expanded={open}
                aria-controls={open ? listboxId : undefined}
                onClick={handleTriggerClick}
                onKeyDown={handleTriggerKeyDown}
                data-value={value}
                data-testid={testId}
            >
                <span className='AgentComposer__triggerContent'>
                    {leadingIcon}
                    <span className='AgentComposer__controlLabel'>{displayLabel}</span>
                </span>
                <ChevronDownIcon
                    size={13}
                    className={classNames('AgentComposer__chevron', {
                        'AgentComposer__chevron--open': open,
                    })}
                />
            </button>
            {renderedMenu}
        </div>
    );
};

export default ComposerSelect;
