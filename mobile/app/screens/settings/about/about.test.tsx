// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Clipboard from '@react-native-clipboard/clipboard';
import {fireEvent} from '@testing-library/react-native';
import React from 'react';

import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import About from './about';

describe('About server version', () => {
    it.each([
        {locale: 'en', build: '', version: '12.2.0', label: 'Server Version:'},
        {locale: 'ru', build: ' ', version: '12.2.0', label: 'Версия сервера:'},
        {locale: 'ru', build: '12.2.0', version: '12.2.0', label: 'Версия сервера:'},
        {locale: 'en', build: '52', version: '12.2.0 (Build 52)', label: 'Server Version:'},
        {locale: 'ru', build: '52', version: '12.2.0 (сборка 52)', label: 'Версия сервера:'},
    ])('should display and copy "$label $version" for build "$build"', ({locale, build, version, label}) => {
        const config = {BuildNumber: build, Version: '12.2.0', SQLDriverName: 'postgres', SchemaVersion: '1', SiteName: 'Bettermost'} as ClientConfig;
        const {getByTestId} = renderWithIntlAndTheme(<About config={config}/>, {locale});

        expect(getByTestId('about.server_version.value')).toHaveTextContent(version, {exact: true});
        fireEvent.press(getByTestId('about.copy_info'));
        expect(Clipboard.setString).toHaveBeenLastCalledWith(expect.stringContaining(`\n${label} ${version}\n`));
    });
});
