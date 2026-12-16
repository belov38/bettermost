// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {groupSecretTemplates} from './secret_templates';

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
});
