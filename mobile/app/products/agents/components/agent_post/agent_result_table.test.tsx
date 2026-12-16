// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent} from '@testing-library/react-native';
import React from 'react';
import {PixelRatio} from 'react-native';

import {AgentConversationContext} from '@agents/screens/agent_conversation/context';
import Markdown from '@components/markdown/markdown';
import {Preferences, Screens} from '@constants';
import {navigateToScreen} from '@screens/navigation';
import CallbackStore from '@store/callback_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';
import {golosFonts} from '@utils/golos_typography';

import type {AgentThread} from '@agents/types';

jest.mock('@screens/navigation', () => ({navigateToScreen: jest.fn()}));

function report(count: number) {
    return [
        '| Client | Due | Date | Status |',
        '|---|---:|---|---|',
        ...Array.from({length: count}, (_, index) => `| Client ${index + 1} | 50 € | 16 Dec | Partially paid |`),
        '',
        'End of report.',
    ].join('\n');
}

function render(value: string, agent = true) {
    return renderWithIntlAndTheme(
        <AgentConversationContext.Provider value={agent ? {id: 'chat'} as AgentThread : undefined}>
            <Markdown
                baseTextStyle={{}}
                enableLatex={true}
                enableInlineLatex={true}
                location={Screens.THREAD}
                maxNodes={2000}
                value={value}
                theme={Preferences.THEMES.denim}
            />
        </AgentConversationContext.Provider>,
    );
}

describe('agent result tables', () => {
    beforeEach(() => {
        jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(1);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        CallbackStore.removeCallback();
        jest.clearAllMocks();
    });

    it('uses the bundled typefaces only inside an agent conversation, leaving code and discussions unchanged', () => {
        const response = '## Платежи\n\nОстаток 50 000 ₽\n\n**Итого**\n\n`Дт 62`';
        const agent = render(response);
        expect(agent.getByText('Платежи')).toHaveStyle(golosFonts.semiBold);
        expect(agent.getByText('Остаток 50 000 ₽')).toHaveStyle(golosFonts.regular);
        expect(agent.getByText('Итого')).toHaveStyle(golosFonts.semiBold);
        expect(agent.getByText('Дт 62')).not.toHaveStyle({fontFamily: golosFonts.regular.fontFamily});
        agent.unmount();
        const ordinary = render(response, false);
        expect(ordinary.getByText('Платежи')).toHaveStyle({fontFamily: 'Metropolis-SemiBold'});
        expect(ordinary.getByText('Итого')).toHaveStyle({fontFamily: 'OpenSans-SemiBold'});
    });

    it('keeps all three records and long status fields visible on a phone', () => {
        const {getByTestId, getAllByTestId, getAllByText, getByText} = render(report(3));
        fireEvent(getByTestId('agents.table'), 'layout', {nativeEvent: {layout: {width: 368}}});
        expect(getAllByTestId('agents.table.record')).toHaveLength(3);
        expect(getAllByText('Partially paid')).toHaveLength(3);
        expect(getByText('Client 3')).toBeVisible();
        expect(getByText('End of report.')).toBeVisible();
        expect(getByTestId('agents.table.open').props.accessibilityLabel).toContain('3 rows, 4 columns');
        fireEvent(getByTestId('agents.table'), 'layout', {nativeEvent: {layout: {width: 800}}});
        expect(getByTestId('agents.table.grid')).toBeVisible();
        expect(getAllByTestId('markdown_table_row')).toHaveLength(4);
    });

    it('pages long tables without growing the post, and opens the complete original grid', () => {
        const {getByTestId, getByText, queryByText, getAllByTestId} = render(report(11));
        fireEvent(getByTestId('agents.table'), 'layout', {nativeEvent: {layout: {width: 366}}});
        expect(getAllByTestId('agents.table.record')).toHaveLength(5);
        expect(getByText('1–5 of 11')).toBeVisible();
        expect(getByTestId('agents.table.previous')).toBeDisabled();
        fireEvent.press(getByTestId('agents.table.next'));
        expect(getByText('6–10 of 11')).toBeVisible();
        expect(queryByText('Client 1')).toBeNull();
        fireEvent.press(getByTestId('agents.table.next'));
        expect(getByText('11 of 11')).toBeVisible();
        expect(getByText('Client 11')).toBeVisible();
        expect(getByTestId('agents.table.next')).toBeDisabled();
        fireEvent.press(getByTestId('agents.table.previous'));
        expect(getByText('Client 6')).toBeVisible();
        fireEvent.press(getByTestId('agents.table.open'));
        expect(navigateToScreen).toHaveBeenCalledWith(Screens.TABLE, expect.objectContaining({width: expect.any(Number)}));
        const callback = CallbackStore.getCallback<() => React.ReactNode>();
        const full = renderWithIntlAndTheme(<>{callback?.()}</>);
        expect(full.getAllByTestId('markdown_table_row')).toHaveLength(12);
        expect(full.getByText('Client 11')).toBeVisible();
    });

    it('leaves standard discussion tables on their usual renderer', () => {
        const {queryByTestId, getByTestId} = render(report(3), false);
        expect(queryByTestId('agents.table')).toBeNull();
        expect(getByTestId('markdown_table')).toBeVisible();
    });
});
