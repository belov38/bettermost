// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {defineMessages, type IntlShape} from 'react-intl';

import type {WorkLogDisplayEntry} from './runtime_request_utils';

type FormatMessage = IntlShape['formatMessage'];

const actions = defineMessages({
    send_mail: {id: 'agent_harness.request.send_email', defaultMessage: 'Send email', description: 'Action reported by an agent or a connected service'},
    send_email: {id: 'agent_harness.request.send_email', defaultMessage: 'Send email', description: 'Action reported by an agent or a connected service'},
    send_message: {id: 'agent_harness.request.send_message', defaultMessage: 'Send message', description: 'Action reported by an agent or a connected service'},
    create_event: {id: 'agent_harness.request.create_event', defaultMessage: 'Create event', description: 'Action reported by an agent or a connected service'},
    create_draft: {id: 'agent_harness.request.create_draft', defaultMessage: 'Create draft', description: 'Action reported by an agent or a connected service'},
    post_message: {id: 'agent_harness.steps.action.post_message', defaultMessage: 'Post message', description: 'Action reported by an agent or a connected service'},
    create_task: {id: 'agent_harness.steps.action.create_task', defaultMessage: 'Create task', description: 'Action reported by an agent or a connected service'},
    update_task: {id: 'agent_harness.steps.action.update_task', defaultMessage: 'Update task', description: 'Action reported by an agent or a connected service'},
    read_payments: {id: 'agent_harness.steps.action.read_payments', defaultMessage: 'Review payments', description: 'Action reported by an agent or a connected service'},
    update_invoice: {id: 'agent_harness.steps.action.update_invoice', defaultMessage: 'Update invoice', description: 'Action reported by an agent or a connected service'},
    create_invoice: {id: 'agent_harness.steps.action.create_invoice', defaultMessage: 'Create invoice', description: 'Action reported by an agent or a connected service'},
    read_file: {id: 'agent_harness.steps.action.read_file', defaultMessage: 'Read file', description: 'Action reported by an agent or a connected service'},
    write_file: {id: 'agent_harness.steps.action.write_file', defaultMessage: 'Write file', description: 'Action reported by an agent or a connected service'},
    file_change: {id: 'agent_harness.steps.action.file_change', defaultMessage: 'Change files', description: 'Action reported by an agent or a connected service'},
    delete_file: {id: 'agent_harness.steps.action.delete_file', defaultMessage: 'Delete file', description: 'Action reported by an agent or a connected service'},
    search: {id: 'agent_harness.steps.action.search', defaultMessage: 'Search', description: 'Action reported by an agent or a connected service'},
    web: {id: 'agent_harness.steps.action.web', defaultMessage: 'Search the web', description: 'Action reported by an agent or a connected service'},
    permissions: {id: 'agent_harness.steps.action.permissions', defaultMessage: 'Request access', description: 'Action reported by an agent or a connected service'},
    command: {id: 'agent_harness.steps.action.command', defaultMessage: 'Run a command', description: 'Action reported by an agent or a connected service'},
    tool: {id: 'agent_harness.steps.action.tool', defaultMessage: 'Action', description: 'Action reported by an agent or a connected service'},
    user_input: {id: 'agent_harness.steps.action.user_input', defaultMessage: 'Question', description: 'Action reported by an agent or a connected service'},
    approval: {id: 'agent_harness.steps.action.approval', defaultMessage: 'Permission', description: 'Action reported by an agent or a connected service'},
});

const statuses = defineMessages({
    pending: {id: 'agent_harness.steps.status.pending', defaultMessage: 'Pending', description: 'State of an action in the personal agent chat'},
    running: {id: 'agent_harness.steps.status.running', defaultMessage: 'In progress', description: 'State of an action in the personal agent chat'},
    completed: {id: 'agent_harness.steps.status.completed', defaultMessage: 'Done', description: 'State of an action in the personal agent chat'},
    approved: {id: 'agent_harness.steps.status.approved', defaultMessage: 'Allowed', description: 'State of an action in the personal agent chat'},
    rejected: {id: 'agent_harness.steps.status.rejected', defaultMessage: 'Declined', description: 'State of an action in the personal agent chat'},
    answered: {id: 'agent_harness.steps.status.answered', defaultMessage: 'Answered', description: 'State of an action in the personal agent chat'},
    expired: {id: 'agent_harness.steps.status.expired', defaultMessage: 'Expired', description: 'State of an action in the personal agent chat'},
    cancelled: {id: 'agent_harness.steps.status.cancelled', defaultMessage: 'Cancelled', description: 'State of an action in the personal agent chat'},
    failed: {id: 'agent_harness.steps.status.failed', defaultMessage: 'Failed', description: 'State of an action in the personal agent chat'},
    interrupted: {id: 'agent_harness.steps.status.interrupted', defaultMessage: 'Stopped', description: 'State of an action in the personal agent chat'},
    queued: {id: 'agent_harness.steps.status.queued', defaultMessage: 'Queued', description: 'State of an action in the personal agent chat'},
    provisioning_environment: {id: 'agent_harness.steps.status.provisioning_environment', defaultMessage: 'Preparing', description: 'State of an action in the personal agent chat'},
    waiting_approval: {id: 'agent_harness.steps.status.waiting_approval', defaultMessage: 'Needs approval', description: 'State of an action in the personal agent chat'},
    waiting_input: {id: 'agent_harness.steps.status.waiting_input', defaultMessage: 'Needs your answer', description: 'State of an action in the personal agent chat'},
});

export function normalizeActionName(name: string) {
    return name.trim().replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();
}

// Only translate known identifiers. Free-form labels and corporate service
// names come from the connected system and must not be guessed.
export function getActionLabel(name: string, formatMessage: FormatMessage): string {
    const key = normalizeActionName(name);
    if (Object.hasOwn(actions, key)) {
        return formatMessage(actions[key as keyof typeof actions]);
    }

    return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
}

export function getStatusLabel(status: string, formatMessage: FormatMessage): string {
    return Object.hasOwn(statuses, status) ? formatMessage(statuses[status as keyof typeof statuses]) : status;
}

export function getStepLabel(entry: WorkLogDisplayEntry, formatMessage: FormatMessage) {
    const category = entry.category;
    const operation = entry.action || 'tool';
    let label: string;
    if (entry.service) {
        label = [entry.service, getActionLabel(operation, formatMessage)].join(' · ');
    } else if (category === 'tool') {
        label = getActionLabel(operation, formatMessage);
    } else {
        const action = {read: 'read_file', edit: 'file_change', web: 'web', search: 'search', command: 'command'}[category];
        label = getActionLabel(action, formatMessage);
    }

    const detail = entry.fileName || (category === 'command' ? entry.commandSummary : undefined);
    return detail ? [label, detail].join(' · ') : label;
}
