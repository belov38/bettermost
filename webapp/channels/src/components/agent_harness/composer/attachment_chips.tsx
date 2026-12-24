// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {CloseIcon, PaperclipIcon} from '@mattermost/compass-icons/components';

import type {AgentComposerAttachment} from './agent_composer';

function formatFileSize(bytes?: number): string {
    if (!bytes || bytes <= 0) {
        return '';
    }
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type Props = {
    files: AgentComposerAttachment[];
    onRemove?: (id: string) => void;
};

const AttachmentChips = ({files, onRemove}: Props) => {
    const {formatMessage} = useIntl();
    return (
        <>
            {files.map((file) => (
                <span
                    key={file.id}
                    className={classNames('AgentComposer__fileChip', {
                        'AgentComposer__fileChip--error': Boolean(file.error),
                        'AgentComposer__fileChip--uploading': Boolean(file.uploading),
                    })}
                >
                    <PaperclipIcon size={13}/>
                    <span
                        className='AgentComposer__fileName'
                        title={file.error || file.name}
                    >
                        {file.name}
                    </span>
                    {file.uploading && (
                        <span className='AgentComposer__fileMeta'>
                            <FormattedMessage
                                id='agent_harness.composer.uploading'
                                defaultMessage='Uploading...'
                            />
                        </span>
                    )}
                    {!file.uploading && file.error && (
                        <span className='AgentComposer__fileMeta AgentComposer__fileMeta--error'>
                            {file.error}
                        </span>
                    )}
                    {!file.uploading && !file.error && file.size && (
                        <span className='AgentComposer__fileMeta'>
                            {formatFileSize(file.size)}
                        </span>
                    )}
                    {onRemove && (
                        <button
                            type='button'
                            className='AgentComposer__fileRemove'
                            onClick={() => onRemove(file.id)}
                            aria-label={formatMessage({
                                id: 'agent_harness.composer.remove_file',
                                defaultMessage: 'Remove {name}',
                            }, {name: file.name})}
                        >
                            <CloseIcon size={12}/>
                        </button>
                    )}
                </span>
            ))}
        </>
    );
};

export default AttachmentChips;
