// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {readableAnswer, tablesForClipboard} from './agent_table';

function makeTable(...rows: string[][]) {
    const table = document.createElement('table');
    rows.forEach((values) => {
        const row = table.insertRow();
        values.forEach((value) => {
            row.insertCell().textContent = value;
        });
    });
    return table;
}

describe('agent spreadsheet copy', () => {
    test('preserves empty cells, values and table boundaries without introducing extra rows or columns', () => {
        const a = makeTable(['Организация', 'Остаток', 'Срок'], [' Север\t\r\nАО ', '50\u00a0000 ₽', '']);
        const b = makeTable(['Изменение'], ['-123,45']);
        expect(tablesForClipboard([a, b])).toBe('Организация\tОстаток\tСрок\nСевер АО\t50 000 ₽\t\n\nИзменение\n-123,45');
    });

    test('treats formula-like values, cell separators and quote prefixes as text', () => {
        const table = makeTable([' =1+1', '\n+SUM(A1)', '-A1', '\u200b@A1', '＝1', '"=A1"', '2\t=2']);
        expect(tablesForClipboard([table])).toBe("'=1+1\t'+SUM(A1)\t'-A1\t'@A1\t'＝1\t'\"=A1\"\t2 =2");
    });
});

describe('text for a personal agent answer', () => {
    const fallback = '**Итого**\n\n| Клиент | Долг |\n|---|---|\n| Север | 50 000 ₽ |';

    test('quotes and copies the visible report without Markdown separators, controls or spreadsheet tabs', () => {
        const post = document.createElement('div');
        const body = document.createElement('div');
        body.className = 'HighlightCite';
        body.innerText = 'Итого\n\nКлиент\tДолг\nСевер\t50 000 ₽';
        post.className = 'AgentPost__markdown';
        post.append(body, document.createTextNode('Copy table'));

        expect(readableAnswer(post, fallback)).toBe('Итого\n\nКлиент · Долг\nСевер · 50 000 ₽');
    });

    test.each(['pre', 'code', 'img', 'a', 'ol', 'ul', 'button'])('keeps the source when %s would lose information or add controls', (tag) => {
        const body = document.createElement('div');
        body.className = 'HighlightCite';
        body.innerText = 'Copy code';
        body.append(document.createElement(tag));
        const post = document.createElement('div');
        post.className = 'AgentPost__markdown';
        post.append(body);
        expect(readableAnswer(post, fallback)).toBe(fallback);
    });

    test('falls back to the clean message if the renderer has unmounted', () => {
        expect(readableAnswer(null, fallback)).toBe(fallback);
    });
});
