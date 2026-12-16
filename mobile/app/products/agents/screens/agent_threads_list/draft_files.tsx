// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Keyboard, Pressable, ScrollView, Text, View} from 'react-native';

import {getAttachmentLimits, validateAttachments} from '@agents/actions/remote/attachments';
import harnessStore from '@agents/store/harness_store';
import CompassIcon from '@components/compass_icon';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {getFormattedFileSize} from '@utils/file';
import {golosTypography} from '@utils/golos_typography';
import {openAttachmentOptions} from '@utils/navigation';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {safeDecodeURIComponent} from '@utils/url';

const messages = defineMessages({
    attach: {id: 'agents.files.attach', defaultMessage: 'Attach files'},
    remove: {id: 'agents.files.remove', defaultMessage: 'Remove {name}'},
    unavailable: {id: 'agents.files.unavailable', defaultMessage: 'Couldn’t prepare a private upload. Try again.'},
    uploading: {id: 'agents.files.uploading', defaultMessage: 'Uploading {number} of {total}…'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    action: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    files: {
        maxHeight: 110,
    },
    file: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.055),
        borderRadius: 14,
        paddingLeft: 12,
        gap: 10,
        minHeight: 48,
        marginBottom: 6,
    },
    column: {flex: 1},
    name: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    detail: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...golosTypography('Body', 50),
    },
    pressed: {opacity: 0.72},
}));

type Props = {
    files: ExtractedFileInfo[];
    disabled?: boolean;
};

type AttachProps = Props & {
    providerId: string;
    runtimeMode?: string;
};

export const AttachFiles = ({files, disabled, providerId, runtimeMode}: AttachProps) => {
    const theme = useTheme();
    const intl = useIntl();
    const styles = getStyleSheet(theme);
    const serverUrl = useServerUrl();

    const attach = usePreventDoubleTap(async () => {
        Keyboard.dismiss();
        const current = harnessStore.captureSession(serverUrl);
        const store = harnessStore.getChatDraft(serverUrl);
        const original = store.value;
        try {
            const limits = await getAttachmentLimits(serverUrl);
            if (!current() || store.value !== original) {
                return;
            }
            const refused = validateAttachments(files, limits, intl);
            if (refused) {
                store.next({...original, error: refused});
                return;
            }
            openAttachmentOptions({
                maxFilesReached: files.length >= limits.maxCount,
                fileCount: files.length,
                maxFileCount: limits.maxCount,
                canUploadFiles: limits.enabled,
                testID: 'agent_threads_list.files',
                onUploadFiles: (picked) => {
                    if (!current() || store.value !== original || !picked.length) {
                        return;
                    }

                    // Only the upload API may supply a server-side file ID.
                    const selected = [...files, ...picked.map(({clientId, name, size, mime_type, localPath}) => ({
                        clientId,
                        name: safeDecodeURIComponent(name),
                        size,
                        mime_type,
                        localPath,
                    }))];
                    const error = validateAttachments(selected, limits, intl);
                    if (error) {
                        store.next({...original, error});
                    } else {
                        store.next({...original, providerId, runtimeMode, files: selected, error: undefined});
                    }
                },
            });
        } catch {
            if (current() && store.value === original) {
                store.next({...original, error: intl.formatMessage(messages.unavailable)});
            }
        }
    });

    return (
        <Pressable
            accessibilityRole='button'
            accessibilityLabel={intl.formatMessage(messages.attach)}
            disabled={disabled}
            onPress={attach}
            style={({pressed}) => [styles.action, pressed && styles.pressed]}
            testID='agent_threads_list.attach'
        >
            <CompassIcon
                name='paperclip'
                size={22}
                color={theme.centerChannelColor}
            />
        </Pressable>
    );
};

export const DraftFiles = ({files, disabled}: Props) => {
    const theme = useTheme();
    const intl = useIntl();
    const styles = getStyleSheet(theme);
    const serverUrl = useServerUrl();
    const next = files.findIndex((file) => !file.id);

    const remove = (index: number) => {
        const store = harnessStore.getChatDraft(serverUrl);
        if (!store.value.sending && store.value.files === files) {
            store.next({...store.value, files: files.filter((_, i) => i !== index), error: undefined});
        }
    };

    return (
        <ScrollView
            style={styles.files}
            keyboardShouldPersistTaps='handled'
            nestedScrollEnabled={true}
        >
            {files.map((file, index) => (
                <View
                    key={file.clientId || file.localPath}
                    style={styles.file}
                >
                    <CompassIcon
                        name={file.id ? 'check-circle-outline' : 'file-generic-outline'}
                        size={22}
                        color={theme.buttonBg}
                    />
                    <View style={styles.column}>
                        <Text
                            numberOfLines={1}
                            ellipsizeMode='middle'
                            style={styles.name}
                        >
                            {file.name}
                        </Text>
                        {Boolean(file.size) && <Text style={styles.detail}>{getFormattedFileSize(file.size!)}</Text>}
                    </View>
                    <Pressable
                        accessibilityRole='button'
                        accessibilityLabel={intl.formatMessage(messages.remove, {name: file.name})}
                        disabled={disabled}
                        onPress={() => remove(index)}
                        style={({pressed}) => [styles.action, pressed && styles.pressed]}
                        testID={`agent_threads_list.file.remove.${index}`}
                    >
                        <CompassIcon
                            name='close'
                            size={20}
                            color={theme.centerChannelColor}
                        />
                    </Pressable>
                </View>
            ))}
            {disabled && next >= 0 && (
                <Text
                    accessibilityLiveRegion='polite'
                    style={styles.detail}
                >
                    {intl.formatMessage(messages.uploading, {number: next + 1, total: files.length})}
                </Text>
            )}
        </ScrollView>
    );
};
