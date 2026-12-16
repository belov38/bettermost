// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createIntl} from 'react-intl';
import {of as of$} from 'rxjs';

import {uploadFile} from '@actions/remote/file';
import {fetchRenderPermissions} from '@actions/remote/render_permissions';
import {SYSTEM_AGENT_BOT_USERNAME} from '@agents/queries/harness';
import {General, ServerErrors} from '@constants';
import {RenderPermissionAction} from '@constants/access_control';
import NetworkManager from '@managers/network_manager';
import {observeRenderPermission, observeShouldFetchRenderPermissions} from '@queries/servers/render_permissions';
import {observeCanUploadFiles} from '@queries/servers/security';
import {getCurrentUserId, observeConfigIntValue, observeMaxFileCount} from '@queries/servers/system';
import RenderPermissionsStore from '@store/render_permissions_store';

import {uploadAgentAttachments} from './attachments';

import type {ClientResponse} from '@mattermost/react-native-network-client';

jest.mock('@actions/remote/file', () => ({uploadFile: jest.fn()}));
jest.mock('@actions/remote/render_permissions', () => ({fetchRenderPermissions: jest.fn()}));
jest.mock('@database/manager', () => ({getServerDatabaseAndOperator: () => ({database: {}})}));
jest.mock('@managers/network_manager', () => ({getClient: jest.fn()}));
jest.mock('@queries/servers/render_permissions', () => ({
    observeRenderPermission: jest.fn(),
    observeShouldFetchRenderPermissions: jest.fn(),
}));
jest.mock('@queries/servers/security', () => ({observeCanUploadFiles: jest.fn()}));
jest.mock('@queries/servers/system', () => ({
    getCurrentUserId: jest.fn(),
    observeConfigIntValue: jest.fn(),
    observeMaxFileCount: jest.fn(),
}));
jest.mock('@store/render_permissions_store', () => ({expireEntry: jest.fn()}));

const SERVER_URL = 'https://example.invalid';
const intl = createIntl({locale: 'en'});
const file: ExtractedFileInfo = {name: 'payments.csv', mime_type: 'text/csv', localPath: 'file:///payments.csv', size: 128};
const bot = {id: 'agent', username: SYSTEM_AGENT_BOT_USERNAME, is_bot: true};
const channel = {id: 'private', name: 'agent__owner', type: General.DM_CHANNEL};

const client = {
    getUserByUsername: jest.fn(),
    createDirectChannel: jest.fn(),
};
const uploaded = jest.fn();

function respond(code: number, data: Record<string, unknown>) {
    jest.mocked(uploadFile).mockImplementationOnce((_server, _file, _channel, _progress, onComplete) => {
        onComplete?.({code, data, ok: code === 201} as ClientResponse);
        return {cancel: jest.fn()};
    });
}

function send(files = [file], current = () => true) {
    return uploadAgentAttachments(SERVER_URL, files, intl, current, uploaded);
}

describe('agent attachments', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        (NetworkManager.getClient as jest.Mock).mockReturnValue(client);
        client.getUserByUsername.mockResolvedValue(bot);
        client.createDirectChannel.mockResolvedValue(channel);
        jest.mocked(getCurrentUserId).mockResolvedValue('owner');
        jest.mocked(observeCanUploadFiles).mockReturnValue(of$(true));
        jest.mocked(observeConfigIntValue).mockReturnValue(of$(256));
        jest.mocked(observeMaxFileCount).mockReturnValue(of$(2));
        jest.mocked(observeShouldFetchRenderPermissions).mockReturnValue(of$(false));
        jest.mocked(observeRenderPermission).mockReturnValue(of$(true));
    });

    it('uploads only to the verified bot DM and preserves attachment order', async () => {
        respond(201, {file_infos: [{id: 'first', channel_id: channel.id}]});
        respond(201, {file_infos: [{id: 'second'}]});
        expect(await send([file, {...file, name: 'invoices.csv'}])).toEqual({ids: ['first', 'second']});
        expect(client.getUserByUsername).toHaveBeenCalledWith(SYSTEM_AGENT_BOT_USERNAME);
        expect(client.createDirectChannel).toHaveBeenCalledWith(['owner', 'agent']);
        expect(observeRenderPermission).toHaveBeenCalledWith(
            expect.anything(), SERVER_URL, channel.id, RenderPermissionAction.UploadFileAttachment, true, false,
        );
        expect(uploadFile).toHaveBeenCalledWith(SERVER_URL, file, channel.id, undefined, expect.any(Function), expect.any(Function));
        expect(uploaded).toHaveBeenCalledTimes(2);
    });

    it('applies mobile upload, file size and count limits before resolving a DM', async () => {
        jest.mocked(observeCanUploadFiles).mockReturnValueOnce(of$(false));
        expect(await send()).toEqual({error: 'File uploads from mobile are disabled.'});
        expect(await send([{...file, size: 257}])).toEqual({error: expect.stringContaining('Files must be less')});
        expect(await send([file, file, file])).toEqual({error: 'Uploads limited to 2 files maximum.'});
        expect(client.getUserByUsername).not.toHaveBeenCalled();
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it.each([
        {...bot, is_bot: false},
        {...bot, username: 'another'},
        {...bot, delete_at: 1000},
    ])('refuses a non-system bot account', async (account) => {
        client.getUserByUsername.mockResolvedValue(account);
        expect(await send()).toHaveProperty('error');
        expect(client.createDirectChannel).not.toHaveBeenCalled();
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it.each([
        {...channel, type: 'O'},
        {...channel, name: 'agent__another'},
        {...channel, delete_at: 1000},
    ])('refuses a mismatched or inactive DM', async (target) => {
        client.createDirectChannel.mockResolvedValue(target);
        expect(await send()).toHaveProperty('error');
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it('rechecks access and fails closed on a missing decision or failed permission fetch', async () => {
        jest.mocked(observeShouldFetchRenderPermissions).mockReturnValue(of$(true));
        jest.mocked(fetchRenderPermissions).mockResolvedValueOnce({error: new Error('unavailable')}).mockResolvedValueOnce({});
        jest.mocked(observeRenderPermission).mockReturnValue(of$(false));
        expect(await send()).toHaveProperty('error');
        expect(await send()).toEqual({error: 'File uploads are restricted in this channel'});
        expect(fetchRenderPermissions).toHaveBeenCalledWith(SERVER_URL, channel.id);
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it('rejects an uploaded file from a different channel and expires a denied policy decision', async () => {
        respond(201, {file_infos: [{id: 'wrong', channel_id: 'other'}]});
        expect(await send()).toHaveProperty('error');
        respond(403, {id: ServerErrors.UPLOAD_DENIED_BY_POLICY_ERROR});
        expect(await send()).toEqual({error: 'File uploads are restricted in this channel'});
        expect(RenderPermissionsStore.expireEntry).toHaveBeenCalledWith(SERVER_URL, channel.id);
        expect(uploaded).not.toHaveBeenCalled();
    });

    it('supports retrying the remaining files without uploading the first one twice', async () => {
        respond(201, {file_infos: [{id: 'first'}]});
        respond(500, {});
        const second = {...file, name: 'invoices.csv'};
        expect(await send([file, second])).toEqual({error: expect.stringContaining('invoices.csv')});
        expect(uploaded).toHaveBeenCalledTimes(1);
        respond(201, {file_infos: [{id: 'second'}]});
        expect(await send([{...file, id: 'first', channel_id: channel.id}, second])).toEqual({ids: ['first', 'second']});
        expect(uploadFile).toHaveBeenCalledTimes(3);
    });

    it('does not reuse an existing upload from another channel', async () => {
        expect(await send([{...file, id: 'first', channel_id: 'other'}])).toHaveProperty('error');
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it('discards a late response after sign-out and does not upload the second file', async () => {
        let current = true;
        jest.mocked(uploadFile).mockImplementationOnce((_server, _file, _channel, _progress, onComplete) => {
            current = false;
            onComplete?.({code: 201, ok: true, data: {file_infos: [{id: 'first'}]}} as ClientResponse);
            return {cancel: jest.fn()};
        });
        expect(await send([file, file], () => current)).toHaveProperty('error');
        expect(uploadFile).toHaveBeenCalledTimes(1);
        expect(uploaded).not.toHaveBeenCalled();
    });
});
