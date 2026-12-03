// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {withDatabase, withObservables} from '@nozbe/watermelondb/react';
import React from 'react';
import {distinctUntilChanged, map} from 'rxjs/operators';

import {observeConfigBooleanValue, observeConfigIntValue, observeConfigValue} from '@queries/servers/system';

import Markdown from './markdown';

import type {WithDatabaseArgs} from '@typings/database/database';

const EMPTY_SCHEMES: string[] = [];

function parseCustomUrlSchemes(value?: string): string[] {
    if (!value) {
        return EMPTY_SCHEMES;
    }
    const parsed = value.split(',').map((s) => s.trim()).filter(Boolean);
    return parsed.length > 0 ? parsed : EMPTY_SCHEMES;
}

const enhanced = withObservables([], ({database}: WithDatabaseArgs) => {
    const enableLatex = observeConfigBooleanValue(database, 'EnableLatex');
    const enableInlineLatex = observeConfigBooleanValue(database, 'EnableInlineLatex');
    const maxNodes = observeConfigIntValue(database, 'MaxMarkdownNodes');
    const minimumHashtagLength = observeConfigIntValue(database, 'MinimumHashtagLength');
    const customUrlSchemes = observeConfigValue(database, 'CustomUrlSchemes').pipe(
        distinctUntilChanged(),
        map(parseCustomUrlSchemes),
    );

    return {
        customUrlSchemes,
        enableLatex,
        enableInlineLatex,
        maxNodes,
        minimumHashtagLength,
    };
});

export default withDatabase(enhanced(React.memo(Markdown)));
