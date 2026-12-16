// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState} from 'react';
import type {IntlShape} from 'react-intl';
import {FormattedMessage, useIntl} from 'react-intl';

import {GenericModal} from '@mattermost/components';
import type {AgentRuntimeRequest} from '@mattermost/types/agent_harness';

import {getActionLabel, normalizeActionName} from './action_labels';
import {asRecord, getToolArguments, getToolIdentity} from './runtime_request_utils';

import './approval_actions.scss';

type Props = {
    className: string;
    requestId: string;
    disabled: boolean;
    onApprove: () => void;
};

export function AllowInChatButton({className, requestId, disabled, onApprove}: Props) {
    const {formatMessage} = useIntl();
    const [confirming, setConfirming] = useState(false);
    const close = () => setConfirming(false);

    return (
        <>
            <button
                type='button'
                className={className}
                disabled={disabled}
                aria-haspopup='dialog'
                onClick={() => setConfirming(true)}
                data-testid={`agent-request-allow-thread-${requestId}`}
            >
                <FormattedMessage
                    id='agent_harness.request.allow_for_thread'
                    defaultMessage='Allow in this chat…'
                    description='Opens a confirmation before switching this agent conversation to autonomous access'
                />
            </button>
            {confirming && (
                <GenericModal
                    compassDesign={true}
                    onHide={close}
                    handleCancel={close}
                    autoFocusConfirmButton={false}
                    autoCloseOnConfirmButton={false}
                    isConfirmDisabled={disabled}
                    modalHeaderText={formatMessage({
                        id: 'agent_harness.request.autonomy_title',
                        defaultMessage: 'Allow actions without asking again?',
                        description: 'Confirmation title when expanding agent permissions for this conversation',
                    })}
                    confirmButtonText={formatMessage({
                        id: 'agent_harness.request.autonomy_confirm',
                        defaultMessage: 'Allow and change access',
                        description: 'Confirm approving pending steps and enabling autonomous access in this conversation',
                    })}
                    handleConfirm={() => {
                        close();
                        if (!disabled) {
                            onApprove();
                        }
                    }}
                >
                    <FormattedMessage
                        id='agent_harness.request.autonomy_body'
                        defaultMessage='This approves the current action and other pending actions for this task. The agent can also act on future requests in this chat without asking you first. To approve just this step, cancel and choose “Allow once”.'
                        description='Consequences of allowing an agent to run autonomously for a whole conversation'
                    />
                </GenericModal>
            )}
        </>
    );
}

function asText(value: unknown): string {
    if (Array.isArray(value)) {
        return value.filter((item) => typeof item === 'string').join(', ');
    }
    return typeof value === 'string' ? value.trim() : '';
}

function asRecipients(value: unknown): string {
    const recipients = Array.isArray(value) ? value : [value];
    return recipients.map((item) => {
        if (item && typeof item === 'object') {
            const recipient = asRecord(item);
            const contact = asRecord(recipient?.emailAddress) || recipient;
            const email = asText(contact?.email) || asText(contact?.address);
            const name = asText(contact?.name) || asText(contact?.displayName);
            return [name, email].filter(Boolean).join(' · ');
        }
        return asText(item);
    }).filter(Boolean).join(', ');
}

function actionTime(value: unknown, formatDate: IntlShape['formatDate']) {
    // Format the displayed calendar day independently. A service can send a
    // wall time in a different time zone from the one used by the user.
    const record = asRecord(value);
    const raw = asText(record?.dateTime) || asText(record?.date) || asText(value);
    const match = raw.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/);
    if (!match) {
        return raw;
    }
    const [, day, time, seconds, offset] = match;
    const date = new Date(day + 'T12:00:00Z');
    if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(day)) {
        return raw;
    }
    const display = formatDate(date, {day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'});
    if (!time) {
        return display;
    }
    const clock = time + (seconds && !(/^:00(?:\.0+)?$/).test(seconds) ? seconds : '');
    const zone = offset ? 'UTC' + (offset === 'Z' ? '' : offset.replace(/^([+-])0?(\d+):00$/, '$1$2')) : asText(record?.timeZone);
    return display + ', ' + clock + (zone ? ' (' + zone + ')' : '');
}

function attachmentNames(value: unknown) {
    if (!Array.isArray(value)) {
        return [];
    }

    // Never display the encoded document content or a signed download URL.
    return value.map(asRecord).map((file) => asText(file?.name) || asText(file?.filename) || asText(file?.file_name)).filter(Boolean);
}

export function ApprovalContext({request}: {request: AgentRuntimeRequest}) {
    const {formatMessage, formatDate} = useIntl();
    const payload = request.payload || {};
    const {service, action} = getToolIdentity(payload);
    if (!service) {
        return null;
    }
    const args = getToolArguments(payload) || {};
    const normalized = normalizeActionName(action);
    const mail = asRecord(args.message) || args;
    const recipient = asRecipients(mail.toRecipients) || asRecipients(mail.to) || asRecipients(args.recipients) || asRecipients(args.recipient) || asRecipients(args.email);
    const channel = asText(args.channel_name) || asText(args.channel) || asText(args.channel_id);
    const subject = asText(mail.subject) || asText(args.subject);
    const file = asText(args.file_name) || asText(args.filename);
    const attachments = new Set([...attachmentNames(args.attachments), ...attachmentNames(mail.attachments)]);
    const amount = typeof args.amount === 'number' ? String(args.amount) : asText(args.amount);
    const target = asText(args.record_name) || asText(args.document_name) || asText(args.target);
    const event = asRecord(args.event) || args;
    const task = asRecord(args.task) || args;
    const isEvent = ['create_event', 'update_event', 'create_calendar_event', 'schedule_meeting'].includes(normalized);
    const isTask = ['create_task', 'update_task', 'assign_task'].includes(normalized);

    // Render only the proposed message as plain text. Never insert HTML or
    // stringify an entire object that may include credentials.
    const body = ['send_email', 'send_mail', 'send_message', 'create_draft', 'post_message'].includes(normalized) ?
        asText(asRecord(mail.body)?.content) || asText(mail.body) || asText(args.message) || asText(args.text) : '';
    const fields: Array<[string, string | false]> = [
        [formatMessage({id: 'agent_harness.request.service', defaultMessage: 'Service', description: 'Service identified by the agent when requesting permission'}), service],
        [formatMessage({id: 'agent_harness.request.action', defaultMessage: 'Action', description: 'Action requested by an agent'}), getActionLabel(action, formatMessage)],
        [formatMessage({id: 'agent_harness.request.recipient', defaultMessage: 'To', description: 'Recipient of a message the agent wants to send'}), recipient],
        [formatMessage({id: 'agent_harness.request.cc', defaultMessage: 'Cc', description: 'Additional recipients of the proposed message'}), asRecipients(mail.ccRecipients) || asRecipients(mail.cc) || asRecipients(args.cc)],
        [formatMessage({id: 'agent_harness.request.bcc', defaultMessage: 'Bcc', description: 'Hidden recipients of the proposed message'}), asRecipients(mail.bccRecipients) || asRecipients(mail.bcc) || asRecipients(args.bcc)],
        [formatMessage({id: 'agent_harness.request.channel', defaultMessage: 'Channel', description: 'Destination channel of an agent action'}), channel],
        [formatMessage({id: 'agent_harness.request.subject', defaultMessage: 'Subject', description: 'Subject of an email the agent wants to send'}), subject],
        [formatMessage({id: 'agent_harness.request.event', defaultMessage: 'Event', description: 'Field shown before confirming a connected service action'}), isEvent && (asText(event.summary) || asText(event.title))],
        [formatMessage({id: 'agent_harness.request.starts', defaultMessage: 'Starts', description: 'Field shown before confirming a connected service action'}), isEvent && actionTime(event.start, formatDate)],
        [formatMessage({id: 'agent_harness.request.ends', defaultMessage: 'Ends', description: 'Field shown before confirming a connected service action'}), isEvent && actionTime(event.end, formatDate)],
        [formatMessage({id: 'agent_harness.request.attendees', defaultMessage: 'Attendees', description: 'Field shown before confirming a connected service action'}), isEvent && asRecipients(event.attendees)],
        [formatMessage({id: 'agent_harness.request.task', defaultMessage: 'Task', description: 'Field shown before confirming a connected service action'}), isTask && asText(task.title)],
        [formatMessage({id: 'agent_harness.request.project', defaultMessage: 'Project', description: 'Field shown before confirming a connected service action'}), isTask && (asText(asRecord(task.project)?.name) || asText(task.project))],
        [formatMessage({id: 'agent_harness.request.assignee', defaultMessage: 'Assigned to', description: 'Field shown before confirming a connected service action'}), isTask && asRecipients(task.assignee)],
        [formatMessage({id: 'agent_harness.request.due', defaultMessage: 'Due date', description: 'Field shown before confirming a connected service action'}), isTask && actionTime(task.due_date ?? task.dueDate, formatDate)],
        [formatMessage({id: 'agent_harness.request.file', defaultMessage: 'File', description: 'File named by a connected service'}), file],
        [formatMessage({id: 'agent_harness.request.attachments', defaultMessage: 'Attachments', description: 'File names attached to a proposed message'}), Array.from(attachments).join(', ')],
        [formatMessage({id: 'agent_harness.request.record', defaultMessage: 'Record', description: 'Record affected by an agent action'}), target],
        [formatMessage({id: 'agent_harness.request.amount', defaultMessage: 'Amount', description: 'Amount and currency supplied by the connected service'}), amount && [amount, asText(args.currency)].filter(Boolean).join(' ')],
        [formatMessage({id: 'agent_harness.request.body', defaultMessage: 'Message', description: 'Text that would be sent to the indicated recipient'}), body],
    ];

    return (
        <dl className='AgentApprovalContext'>
            {fields.filter(([, value]) => value).map(([label, value]) => (
                <React.Fragment key={label}>
                    <dt>{label}</dt>
                    <dd><bdi>{value}</bdi></dd>
                </React.Fragment>
            ))}
        </dl>
    );
}
