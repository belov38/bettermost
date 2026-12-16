// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {defineMessages, type IntlShape} from 'react-intl';
import {combineLatest, firstValueFrom} from 'rxjs';

import {uploadFile} from '@actions/remote/file';
import {fetchRenderPermissions} from '@actions/remote/render_permissions';
import {SYSTEM_AGENT_BOT_USERNAME} from '@agents/queries/harness';
import {General, ServerErrors} from '@constants';
import {RenderPermissionAction} from '@constants/access_control';
import {DEFAULT_SERVER_MAX_FILE_SIZE} from '@constants/post_draft';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {observeRenderPermission, observeShouldFetchRenderPermissions} from '@queries/servers/render_permissions';
import {observeCanUploadFiles} from '@queries/servers/security';
import {getCurrentUserId, observeConfigIntValue, observeMaxFileCount} from '@queries/servers/system';
import RenderPermissionsStore from '@store/render_permissions_store';
import {getDirectChannelName} from '@utils/channel';
import {fileMaxWarning, fileSizeWarning, uploadDisabledByPolicyWarning, uploadDisabledWarning} from '@utils/file';

const messages = defineMessages({
    unavailable: {id: 'agents.files.unavailable', defaultMessage: 'Couldn’t prepare a private upload. Try again.'},
    failed: {id: 'agents.files.failed', defaultMessage: 'Couldn’t upload {name}. Try again or remove the file.'},
});

export async function getAttachmentLimits(serverUrl: string) {
    const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
    return firstValueFrom(combineLatest({
        enabled: observeCanUploadFiles(database),
        maxSize: observeConfigIntValue(database, 'MaxFileSize', DEFAULT_SERVER_MAX_FILE_SIZE),
        maxCount: observeMaxFileCount(database),
    }));
}

export function validateAttachments(files: ExtractedFileInfo[], limits: Awaited<ReturnType<typeof getAttachmentLimits>>, intl: IntlShape) {
    if (!limits.enabled) {
        return uploadDisabledWarning(intl);
    }
    if (files.length > limits.maxCount) {
        return fileMaxWarning(intl, limits.maxCount);
    }
    if (files.some((file) => (file.size || 0) > limits.maxSize)) {
        return fileSizeWarning(intl, limits.maxSize);
    }
    return undefined;
}

function uploadOne(serverUrl: string, channelId: string, file: ExtractedFileInfo, intl: IntlShape) {
    return new Promise<{id: string} | {error: string}>((resolve) => {
        const fail = () => resolve({error: intl.formatMessage(messages.failed, {name: file.name})});
        const result = uploadFile(serverUrl, file, channelId, undefined, (response) => {
            const info = (response.data?.file_infos as FileInfo[] | undefined)?.[0];
            if (response.code === 201 && info?.id && (!info.channel_id || info.channel_id === channelId)) {
                resolve({id: info.id});
            } else if (response.data?.id === ServerErrors.UPLOAD_DENIED_BY_POLICY_ERROR) {
                RenderPermissionsStore.expireEntry(serverUrl, channelId);
                resolve({error: uploadDisabledByPolicyWarning(intl)});
            } else {
                fail();
            }
        }, fail);
        if (result.error) {
            fail();
        }
    });
}

// Select files locally first. Resolve the private agent DM and upload only on
// Send, without creating a channel draft or navigating to a regular discussion.
export async function uploadAgentAttachments(
    serverUrl: string,
    files: ExtractedFileInfo[],
    intl: IntlShape,
    isCurrent: () => boolean,
    onUploaded: (index: number, id: string, channelId: string) => void,
): Promise<{ids: string[]} | {error: string}> {
    const unavailable = {error: intl.formatMessage(messages.unavailable)};
    try {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const invalid = validateAttachments(files, await getAttachmentLimits(serverUrl), intl);
        if (invalid) {
            return {error: invalid};
        }
        const ownerId = await getCurrentUserId(database);
        if (!ownerId || !isCurrent()) {
            return unavailable;
        }
        const client = NetworkManager.getClient(serverUrl);
        const bot = await client.getUserByUsername(SYSTEM_AGENT_BOT_USERNAME);
        if (!isCurrent() || !bot?.id || !bot.is_bot || bot.delete_at || bot.username !== SYSTEM_AGENT_BOT_USERNAME) {
            return unavailable;
        }
        const channel = await client.createDirectChannel([ownerId, bot.id]);
        if (!isCurrent() || !channel?.id || channel.type !== General.DM_CHANNEL || channel.name !== getDirectChannelName(ownerId, bot.id) || channel.delete_at) {
            return unavailable;
        }

        if (await firstValueFrom(observeShouldFetchRenderPermissions(database, serverUrl, channel.id))) {
            const permissions = await fetchRenderPermissions(serverUrl, channel.id);
            if (permissions.error || !isCurrent()) {
                return unavailable;
            }
        }
        const canUpload = await firstValueFrom(observeRenderPermission(
            database, serverUrl, channel.id, RenderPermissionAction.UploadFileAttachment, true, false,
        ));
        if (!canUpload) {
            return {error: uploadDisabledByPolicyWarning(intl)};
        }

        const ids: string[] = [];
        for (const [index, file] of files.entries()) {
            if (!isCurrent()) {
                return unavailable;
            }

            // A retry can reuse a file that finished before a later file failed.
            if (file.id) {
                if (file.channel_id !== channel.id) {
                    return unavailable;
                }
                ids.push(file.id);
                continue;
            }
            // eslint-disable-next-line no-await-in-loop -- stop at the first failure or session change and keep earlier uploads for a retry.
            const result = await uploadOne(serverUrl, channel.id, file, intl);
            if ('error' in result) {
                return result;
            }
            if (!isCurrent()) {
                return unavailable;
            }
            onUploaded(index, result.id, channel.id);
            ids.push(result.id);
        }
        return {ids};
    } catch {
        return unavailable;
    }
}
