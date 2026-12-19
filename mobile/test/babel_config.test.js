// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {transformSync} from '@babel/core';

const transform = (filename, source) => transformSync(source, {
    filename,
    envName: 'production',
    caller: {name: 'metro', platform: 'ios', isDev: false},
}).code;

describe('Mobile release bundle', () => {
    it('should preserve the runtime Jest check in Reanimated', () => {
        const code = transform(
            'node_modules/react-native-reanimated/src/common/constants/platform.ts',
            'export const IS_JEST = !!process.env.JEST_WORKER_ID;',
        );

        expect(code).toContain('process.env.JEST_WORKER_ID');
    });

    it('should still resolve app environment imports at build time', () => {
        const code = transform(
            'index.tsx',
            "import {RUNNING_E2E} from '@env'; export const enabled = RUNNING_E2E;",
        );

        expect(code).not.toContain('@env');
    });
});
