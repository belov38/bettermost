// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {groupSecretTemplates, matchesSecretTemplatePattern} from './secret_templates';

describe('secret templates', () => {
    it('should group templates in the order the admin listed them', () => {
        const groups = groupSecretTemplates([
            {key: 'B_USER', label: 'B user', group: 'Server B', required: true, sensitive: false},
            {key: 'TOKEN', label: 'Token', required: false, sensitive: true},
            {key: 'B_PASS', label: 'B password', group: ' Server B ', required: true, sensitive: true},
        ]);
        expect(groups).toHaveLength(2);
        expect(groups[0].name).toBe('Server B');
        expect(groups[0].templates.map((t) => t.key)).toEqual(['B_USER', 'B_PASS']);
        expect(groups[1].name).toBe('');
        expect(groups[1].templates.map((t) => t.key)).toEqual(['TOKEN']);
    });

    it('should match the whole value and let the server decide on patterns JavaScript cannot compile', () => {
        expect(matchesSecretTemplatePattern('[0-9]{4}', '1234')).toBe(true);
        expect(matchesSecretTemplatePattern('[0-9]{4}', '12345')).toBe(false);
        expect(matchesSecretTemplatePattern('a|b', 'ab')).toBe(false);
        expect(matchesSecretTemplatePattern(undefined, 'anything')).toBe(true);
        expect(matchesSecretTemplatePattern('(?P<name>x)', 'y')).toBe(true);
    });
});
