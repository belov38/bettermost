// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {separateAgentMessages} from './paragraphs';

import type {AgentTurnItem} from '@agents/types';

const item = (text: string): AgentTurnItem => ({
    id: text,
    run_id: 'run',
    ordinal: 0,
    title: '',
    kind: 'text',
    status: 'completed',
    payload: {text},
    create_at: 1,
    update_at: 1,
});

describe('separateAgentMessages', () => {
    it('restores the boundary between a progress message and the answer', () => {
        const items = [item('Сделаю пример.'), {...item('Ignored'), kind: 'command' as const}, item('Готово!')];
        expect(separateAgentMessages('Сделаю пример.Готово!', items)).toBe('Сделаю пример.\n\nГотово!');
    });

    it('leaves partial streams, existing breaks, code and single messages alone', () => {
        const items = [item('First.'), item('Second')];
        expect(separateAgentMessages('First.Sec', items)).toBe('First.Sec');
        expect(separateAgentMessages('First.\nSecond', items)).toBe('First.\nSecond');
        expect(separateAgentMessages('v1.24', [item('v1.'), item('24')])).toBe('v1.24');
        expect(separateAgentMessages('Foo.Bar', [item('Foo.Bar')])).toBe('Foo.Bar');
    });
});
