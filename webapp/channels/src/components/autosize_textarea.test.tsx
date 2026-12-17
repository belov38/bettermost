// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, render, waitFor} from '@testing-library/react';
import React from 'react';

import AutosizeTextarea from './autosize_textarea';

describe('AutosizeTextarea', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('remeasures an unchanged draft when a side panel resizes its container', async () => {
        let resize: ResizeObserverCallback;
        const observer = {observe: jest.fn(), disconnect: jest.fn(), unobserve: jest.fn()};
        jest.spyOn(global, 'ResizeObserver').mockImplementation((callback) => {
            resize = callback;
            return observer;
        });
        const onWidthChange = jest.fn();
        const {container, unmount} = render(
            <AutosizeTextarea
                defaultValue='Draft'
                onWidthChange={onWidthChange}
            />,
        );
        const reference = container.querySelector('#autosize_textarea-reference')!;
        expect(observer.observe).toHaveBeenCalledWith(reference.parentElement);
        Object.defineProperties(reference, {
            offsetWidth: {value: 310},
            scrollHeight: {value: 70},
        });

        act(() => resize([], observer));
        await waitFor(() => expect(onWidthChange).toHaveBeenCalledWith(310));
        expect(container.querySelector('textarea')).toHaveStyle({height: '70px'});

        unmount();
        expect(observer.disconnect).toHaveBeenCalled();
    });
});
