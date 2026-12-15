// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {transliterateCyrillic} from 'utils/transliterate';

describe('transliterateCyrillic', () => {
    test.each([
        ['Компания', 'kompaniya'],
        ['ЖУРНАЛ', 'zhurnal'],
        ['объявление', 'obyavlenie'],
        ['Їжак', 'yizhak'],
        ['Љубљана', 'ljubljana'],
    ])('transliterates %s', (input, expected) => {
        expect(transliterateCyrillic(input)).toBe(expected);
    });

    test('leaves other characters unchanged', () => {
        expect(transliterateCyrillic('Acme 2026 — Café 公司')).toBe('Acme 2026 — Café 公司');
    });
});
