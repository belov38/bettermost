// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Clipboard from '@react-native-clipboard/clipboard';
import {fireEvent, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Alert} from 'react-native';

import {Preferences} from '@constants';
import {renderWithIntl} from '@test/intl-test-helper';

import SkinEditor from './skin_editor';

jest.mock('@react-native-clipboard/clipboard', () => ({
    getString: jest.fn(),
    setString: jest.fn(),
}));

const allowed = ['telegramlight', 'telegramdark', 'norddark', 'nordlight'];

describe('SkinEditor', () => {
    const save = jest.fn();

    beforeEach(() => {
        jest.clearAllMocks();
        save.mockResolvedValue(true);
        jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());
        renderWithIntl(
            <SkinEditor
                theme={Preferences.THEMES.telegramlight}
                allowed={allowed}
                save={save}
            />,
        );
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('saves system mode without changing the stored base variant', () => {
        fireEvent.press(screen.getByText('System'));
        expect(save).toHaveBeenCalledWith({...Preferences.THEMES.telegramlight, skin: '{"mode":"system"}'});
    });

    it('uses the selected palette in the preview, exports and applies the same options', () => {
        fireEvent.press(screen.getByTestId('skin.toggle'));
        fireEvent.press(screen.getByText('Dark'));
        fireEvent.press(screen.getByLabelText('Dark palette, Nord'));
        fireEvent.press(screen.getByTestId('skin.size.plus'));
        expect(screen.getByTestId('skin.preview')).toHaveStyle({backgroundColor: Preferences.THEMES.norddark.centerChannelBg});
        expect(screen.getByText('How about this version?')).toHaveStyle({fontSize: 17});
        expect(save).not.toHaveBeenCalled();

        fireEvent.press(screen.getByTestId('skin.copy'));
        const exported = JSON.parse(jest.mocked(Clipboard.setString).mock.calls[0][0]);
        expect(exported).toEqual({version: 1, type: 'TelegramLight', options: {mode: 'dark', darkPalette: 'norddark', size: 17}});

        fireEvent.press(screen.getByTestId('skin.apply'));
        expect(save).toHaveBeenCalledWith({...Preferences.THEMES.telegramlight, skin: JSON.stringify(exported.options)});
    });

    it.each([true, false])('refreshes a draft on paste only when the save succeeds (%s)', async (success) => {
        fireEvent.press(screen.getByTestId('skin.toggle'));
        fireEvent.press(screen.getByTestId('skin.size.plus'));
        save.mockResolvedValueOnce(success);
        jest.mocked(Clipboard.getString).mockResolvedValue(JSON.stringify({version: 1, type: 'TelegramLight', options: {}}));
        fireEvent.press(screen.getByTestId('skin.import'));
        await waitFor(() => expect(save).toHaveBeenCalled());
        fireEvent.press(screen.getByTestId('skin.copy'));
        expect(JSON.parse(jest.mocked(Clipboard.setString).mock.calls[0][0]).options).toEqual(success ? {} : {size: 17});
    });

    it('pastes permitted options onto a built-in skin rather than importing arbitrary colors', async () => {
        const options = {radius: 8, wallpaper: false};
        jest.mocked(Clipboard.getString).mockResolvedValue(JSON.stringify({version: 1, type: 'NordDark', options}));
        fireEvent.press(screen.getByTestId('skin.import'));
        await waitFor(() => expect(save).toHaveBeenCalledWith({...Preferences.THEMES.norddark, skin: JSON.stringify(options)}));
    });

    it.each(['broken', '{"version":1,"type":"GlassDark","options":{}}', '{"version":1,"type":"NordDark","options":{"size":42}}'])('rejects invalid or unavailable skins: %s', async (data) => {
        jest.mocked(Clipboard.getString).mockResolvedValue(data);
        fireEvent.press(screen.getByTestId('skin.import'));
        await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith(expect.stringContaining('Could not import')));
        expect(save).not.toHaveBeenCalled();
    });
});

it('previews the native message and composer sizes and can reset the Mattermost skin', () => {
    const save = jest.fn().mockResolvedValue(true);
    const theme = Preferences.THEMES.mattermostdark;
    renderWithIntl(
        <SkinEditor
            theme={theme}
            allowed={['mattermostlight', 'mattermostdark']}
            save={save}
        />,
    );
    fireEvent.press(screen.getByTestId('skin.toggle'));
    expect(screen.getByText('How about this version?')).toHaveStyle({fontSize: 16});
    fireEvent.press(screen.getByTestId('skin.size.plus'));
    expect(screen.getByText('How about this version?')).toHaveStyle({fontSize: 17});
    expect(screen.getByText('Write a message')).toHaveStyle({fontSize: 15});
    fireEvent.press(screen.getByTestId('skin.reset'));
    fireEvent.press(screen.getByTestId('skin.apply'));
    expect(save).toHaveBeenCalledWith(theme);
});

it('preserves unknown options on Apply until the user explicitly resets the skin', () => {
    const save = jest.fn().mockResolvedValue(true);
    const theme = {...Preferences.THEMES.telegramlight, skin: '{"future":true}'};
    renderWithIntl(
        <SkinEditor
            theme={theme}
            allowed={allowed}
            save={save}
        />,
    );
    fireEvent.press(screen.getByTestId('skin.toggle'));
    fireEvent.press(screen.getByTestId('skin.apply'));
    expect(save).toHaveBeenLastCalledWith(theme);
    fireEvent.press(screen.getByTestId('skin.reset'));
    fireEvent.press(screen.getByTestId('skin.apply'));
    expect(save).toHaveBeenLastCalledWith(Preferences.THEMES.telegramlight);
});
