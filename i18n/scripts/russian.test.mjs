// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {isBlank, parseCatalog} from './lib/catalogs.mjs';
import {readGlossary, readStyle} from './lib/glossary.mjs';
import {workingTree} from './lib/repo.mjs';
import {checkTranslation} from './lib/rules.mjs';

const tree = workingTree(fileURLToPath(new URL('../../', import.meta.url)));
const locale = 'ru';
const glossary = readGlossary(tree, locale);
const style = readStyle(tree, locale);

// Check the catalogs loaded by each product. Calls' recorder and widget use
// the web plugin's messages. Its server ships a complete replacement catalog.
const callsWeb = ['plugins/calls/webapp/i18n', 'i18n/overrides/calls/webapp'];
const products = [
    {dir: 'webapp/channels/src/i18n'},
    {dir: 'server/i18n', surface: 'server'},
    {dir: 'desktop/i18n'},
    {dir: 'mobile/assets/base/i18n', translations: ['mobile/assets/base/i18n', 'mobile/assets/override/i18n']},
    {dir: 'plugins/calls/webapp/i18n', translations: callsWeb},
    {dir: 'plugins/calls/standalone/i18n', translations: callsWeb},
    {dir: 'plugins/calls/server/i18n', surface: 'server', translations: ['i18n/overrides/calls/server']},
];

function read(file, surface) {
    const text = tree.read(file);
    assert.ok(text, `Missing ${file}`);
    const {map, order} = parseCatalog(text, surface);
    assert.equal(map.size, order.length, `Duplicate message ID in ${file}`);
    return map;
}

for (const {dir, surface = 'webapp', translations = [dir]} of products) {
    test(`${dir} has complete English and Russian messages`, () => {
        const source = read(`${dir}/en.json`, surface);
        const russian = new Map(translations.flatMap((path) => [...read(`${path}/ru.json`, surface)]));
        const failures = [];
        assert.ok(source.size, 'Empty English catalog');
        for (const [key, message] of source) {
            const english = message.defaultMessage ?? message;
            const value = russian.get(key);
            if (isBlank(english) || isBlank(value)) {
                failures.push(`${key}: missing ${isBlank(english) ? 'English' : 'Russian'} text`);
                continue;
            }
            const item = {english, description: message.description || ''};
            for (const finding of checkTranslation({item, value, surface, glossary, style, locale})) {
                if (finding.severity === 'error') {
                    failures.push(`${key}: ${finding.message}`);
                }
            }
        }
        assert.deepEqual(failures, []);
    });
}
