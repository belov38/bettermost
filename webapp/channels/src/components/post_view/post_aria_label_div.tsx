// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {Post} from '@mattermost/types/posts';

import {usePostAriaLabel} from 'utils/post_utils';

export type Props = React.HTMLProps<HTMLDivElement> & {
    post: Post;
    systemMessageId?: string;
    autotranslated: boolean;
};

const PostAriaLabelDiv = React.forwardRef((props: Props, ref: React.Ref<HTMLDivElement>) => {
    const {
        children,
        post,
        systemMessageId,
        autotranslated,
        ...otherProps
    } = props;

    const ariaLabel = usePostAriaLabel(post, autotranslated, Boolean(systemMessageId));

    return (
        <div
            ref={ref}
            aria-label={ariaLabel}
            aria-labelledby={systemMessageId ? `${otherProps.id} ${systemMessageId}` : undefined}
            {...otherProps}
        >
            {children}
        </div>
    );
});

PostAriaLabelDiv.displayName = 'PostAriaLabelDiv';

export default PostAriaLabelDiv;
