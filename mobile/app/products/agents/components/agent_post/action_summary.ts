// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {defineMessages, type IntlShape} from 'react-intl';

import {safeParseJSON} from '@utils/helpers';

import type {AgentRuntimeRequest} from '@agents/types';

const operations = defineMessages({
    create_draft: {id: 'agents.action.draft', defaultMessage: 'Create draft'},
    send_email: {id: 'agents.action.email', defaultMessage: 'Send email'},
    send_message: {id: 'agents.action.message', defaultMessage: 'Send message'},
    post_message: {id: 'agents.action.post', defaultMessage: 'Post message'},
    create_task: {id: 'agents.action.create_task', defaultMessage: 'Create task'},
    update_task: {id: 'agents.action.update_task', defaultMessage: 'Update task'},
    create_event: {id: 'agents.action.event', defaultMessage: 'Create calendar event'},
    read_payments: {id: 'agents.action.read_payments', defaultMessage: 'Review payments'},
    read_file: {id: 'agents.action.read', defaultMessage: 'Read file'},
    write_file: {id: 'agents.action.write', defaultMessage: 'Write file'},
    file_change: {id: 'agents.action.change', defaultMessage: 'Change files'},
    delete_file: {id: 'agents.action.delete', defaultMessage: 'Delete file'},
    search: {id: 'agents.action.search', defaultMessage: 'Search'},
    permissions: {id: 'agents.action.permissions', defaultMessage: 'Request additional access'},
    command: {id: 'agents.action.command', defaultMessage: 'Run a command'},
});

const labels = defineMessages({
    recipient: {id: 'agents.action.recipient', defaultMessage: 'To'},
    cc: {id: 'agents.action.cc', defaultMessage: 'Cc'},
    bcc: {id: 'agents.action.bcc', defaultMessage: 'Bcc'},
    body: {id: 'agents.action.body', defaultMessage: 'Message'},
    subject: {id: 'agents.action.subject', defaultMessage: 'Subject'},
    title: {id: 'agents.action.title', defaultMessage: 'Title'},
    attendees: {id: 'agents.action.attendees', defaultMessage: 'Attendees'},
    start: {id: 'agents.action.start', defaultMessage: 'Starts'},
    end: {id: 'agents.action.end', defaultMessage: 'Ends'},
    location: {id: 'agents.action.location', defaultMessage: 'Location'},
    project: {id: 'agents.action.project', defaultMessage: 'Project'},
    assignee: {id: 'agents.action.assignee', defaultMessage: 'Assigned to'},
    due: {id: 'agents.action.due', defaultMessage: 'Due date'},
    channel: {id: 'agents.action.channel', defaultMessage: 'Channel'},
    file: {id: 'agents.action.file', defaultMessage: 'File'},
    attachments: {id: 'agents.action.attachments', defaultMessage: 'Attachments'},
    folder: {id: 'agents.action.folder', defaultMessage: 'Folder'},
    url: {id: 'agents.action.url', defaultMessage: 'Address'},
    target: {id: 'agents.action.target', defaultMessage: 'Target'},
    amount: {id: 'agents.action.amount', defaultMessage: 'Amount'},
});

const sensitiveField = /contentBytes|content_bytes|password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential/i;

function redact(value: string) {
    return value.
        replace(/(https?:\/\/)(?:[^\s/]+@)?([^\s?#]+)(?:[?#][^\s]*)?/gi, '$1$2').
        replace(/\b(Bearer)\s+\S+/gi, '$1 ••••••').
        replace(/\b(password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential)(?:\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi, '$1 ••••••');
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asArguments(value: unknown) {
    return asRecord(typeof value === 'string' ? safeParseJSON(value) : value);
}

export function formatActionDetails(value?: Record<string, unknown>) {
    if (!value || !Object.keys(value).length) {
        return '';
    }
    try {
        return JSON.stringify(value, (key, item: unknown) => {
            if (sensitiveField.test(key)) {
                return '••••••';
            }
            if (['command', 'argv', 'args'].includes(key) && Array.isArray(item) && item.every((arg) => typeof arg === 'string')) {
                // Credentials can be separate arguments, e.g. --token VALUE.
                return redact(toCommand(item));
            }
            if (typeof item === 'string' && ['arguments', 'input', 'tool_input'].includes(key)) {
                return asArguments(item) || redact(item);
            }
            return typeof item === 'string' ? redact(item) : item;
        }, 2);
    } catch {
        return '';
    }
}

export function canApproveChat({kind, payload}: AgentRuntimeRequest) {
    return kind === 'approval' && payload?.suppress_always_allow !== true &&
        payload?.suppressAlwaysAllowRule !== true && payload?.allow_session !== false &&
        payload?.supports_session_approval !== false && payload?.allow_for_thread !== false &&
        payload?.allows_session !== false;
}

function toCommand(value: unknown) {
    return Array.isArray(value) ? value.map(text).filter(Boolean).join(' ') : text(value);
}

function formatRecipients(value: unknown): string {
    if (Array.isArray(value)) {
        return value.map(formatRecipients).filter(Boolean).join(', ');
    }
    const record = asRecord(value);
    const email = asRecord(record?.emailAddress) || record;
    const address = text(email?.email) || text(email?.address) || text(record?.emailAddress);
    const name = text(email?.name) || text(record?.displayName);
    if (address && name && name !== address) {
        return name + ' <' + address + '>';
    }
    return address || name || text(value);
}

function recipients(...values: unknown[]) {
    return Array.from(new Set(values.map(formatRecipients).filter(Boolean))).join(', ');
}

function actionTime(value: unknown, intl: IntlShape) {
    // Format the displayed calendar day independently. A service can send a
    // wall time in a different time zone from the one used by the phone.
    const record = asRecord(value);
    const raw = text(record?.dateTime) || text(record?.date) || text(value);
    const match = raw.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/);
    if (!match) {
        return raw;
    }
    const [, day, time, seconds, offset] = match;
    const date = new Date(day + 'T12:00:00Z');
    if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(day)) {
        return raw;
    }
    const display = intl.formatDate(date, {day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'});
    if (!time) {
        return display;
    }
    const clock = time + (seconds && !/^:00(?:\.0+)?$/.test(seconds) ? seconds : '');
    const zone = offset ? 'UTC' + (offset === 'Z' ? '' : offset.replace(/^([+-])0?(\d+):00$/, '$1$2')) : text(record?.timeZone);
    return display + ', ' + clock + (zone ? ' (' + zone + ')' : '');
}

function attachmentNames(value: unknown) {
    if (!Array.isArray(value)) {
        return [];
    }

    // Never display the encoded document content or a signed download URL.
    return value.map(asRecord).map((file) => text(file?.name) || text(file?.filename) || text(file?.file_name)).filter(Boolean);
}

function humanize(name: string) {
    return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^\w/, (first) => first.toUpperCase());
}

export function getActionSummary(payload: Record<string, unknown>, intl: IntlShape, stepTitle?: string) {
    const raw = text(payload.tool_name) || text(payload.toolName) || text(payload.name);
    const parts = raw.match(/^mcp(__|::)(.+?)\1(.+)$/i);
    const service = text(payload.mcp_server) || parts?.[2] || '';
    const action = text(payload.mcp_tool) || parts?.[3] || raw;
    const args = asArguments(payload.arguments) || asArguments(payload.input) || asArguments(payload.tool_input) || {};
    const command = toCommand(payload.command) || toCommand(args.command) || text(args.cmd) || text(args.CommandLine);
    const operation = command && !service ? 'command' : action || text(payload.approval_type);
    const key = operation.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
    const localized = Object.prototype.hasOwnProperty.call(operations, key) ? intl.formatMessage(operations[key as keyof typeof operations]) : '';
    const title = text(payload.title);
    const friendlyTitle = stepTitle && stepTitle !== raw && stepTitle !== action && !/^mcp(__|::)/i.test(stepTitle) ? stepTitle : '';
    const label = friendlyTitle || localized || (title !== raw && title) || humanize(operation);
    const reason = text(payload.decision_reason) || text(payload.reason) || text(payload.description) ||
        text(payload.prompt) || text(args.description) || (localized && title !== raw ? title : '');
    const fields: Array<{label: string; value: string}> = [];
    const field = (id: keyof typeof labels, ...values: unknown[]) => {
        const value = values.map((item) => {
            if (Array.isArray(item)) {
                return item.map(text).filter(Boolean).join(', ');
            }
            return typeof item === 'number' ? String(item) : text(item);
        }).find(Boolean);
        if (value) {
            fields.push({label: intl.formatMessage(labels[id]), value: redact(value)});
        }
    };
    const message = asRecord(args.message);
    field('recipient', recipients(args.to, args.recipient, args.recipients, args.email, args.toRecipients, message?.toRecipients, message?.to));
    field('cc', recipients(args.cc, args.ccRecipients, message?.ccRecipients, message?.cc));
    field('bcc', recipients(args.bcc, args.bccRecipients, message?.bccRecipients, message?.bcc));
    field('subject', args.subject, message?.subject);
    field('channel', args.channel_name, args.channel, args.channel_id);
    if (['send_email', 'create_draft', 'send_message', 'post_message'].includes(key)) {
        field('body', args.body, asRecord(args.body)?.content, args.message, args.text, message?.body, asRecord(message?.body)?.content);
    }
    if (key === 'create_event') {
        field('title', args.summary, args.title);
        field('start', actionTime(args.start, intl));
        field('end', actionTime(args.end, intl));
        field('attendees', formatRecipients(args.attendees));
        field('location', args.location, asRecord(args.location)?.displayName);
    } else if (key === 'create_task' || key === 'update_task') {
        field('title', args.title, args.summary, args.name);
        field('project', args.project, asRecord(args.project)?.name);
        field('assignee', recipients(args.assignee, args.assignees));
        field('due', actionTime(args.due_date || args.dueDate || args.dueDateTime, intl));
    }
    field('target', args.record_name, args.document_name, args.target);
    field('file', args.file_path, args.filePath, args.file_name, args.filename, args.path, payload.blocked_path);
    field('attachments', [...attachmentNames(args.attachments), ...attachmentNames(message?.attachments)]);
    field('folder', payload.grant_root);
    field('url', args.url);
    if (typeof args.amount === 'number' || text(args.amount)) {
        field('amount', [String(args.amount), text(args.currency)].filter(Boolean).join(' '));
    }
    return {
        service: redact(service),
        label: redact(label),
        command: redact(command),
        reason: redact(reason),
        fields,
    };
}
