// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentRuntimeRequest} from '@agents/types';

type ParsedQuestionOption = {
    label: string;
    description?: string;
};

type ParsedQuestion = {
    id: string;
    header?: string;
    question: string;
    options: ParsedQuestionOption[];
    multiSelect: boolean;
    allowFreeForm: boolean;
};

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

export function extractQuestionsFromRequest(req: AgentRuntimeRequest): ParsedQuestion[] {
    const payload = req.payload;
    if (!payload || typeof payload !== 'object') {
        return [];
    }
    const rawQuestions = Array.isArray(payload.questions) && payload.questions.length ? payload.questions : [payload];
    const out: ParsedQuestion[] = [];
    for (let i = 0; i < rawQuestions.length; i++) {
        const q = rawQuestions[i] as Record<string, unknown>;
        if (!q || typeof q !== 'object') {
            continue;
        }
        const question = asString(q.question).trim();
        if (!question) {
            continue;
        }
        const id = asString(q.id).trim() || question;
        const header = asString(q.header).trim() || undefined;
        const multiSelect = Boolean(q.multiSelect || q.multi_select);
        const rawOptions = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
        const options: ParsedQuestionOption[] = [];
        for (const opt of rawOptions) {
            if (!opt || typeof opt !== 'object') {
                continue;
            }
            const label = asString(opt.label).trim();
            if (!label) {
                continue;
            }
            options.push({
                label,
                description: asString(opt.description).trim() || undefined,
            });
        }
        const allowFreeForm = !options.length || (q.allow_free_form !== false && q.allowFreeForm !== false && q.isOther !== false);
        out.push({id, header, question, options, multiSelect, allowFreeForm});
    }
    return out;
}

// Recover the labels chosen on either client from the server response.
// Never echo free-form values or arbitrary provider data into the chat.
export function getSelectedLabels(request: AgentRuntimeRequest, question: ParsedQuestion) {
    if (request.kind !== 'user_input' || request.status !== 'answered') {
        return [];
    }
    const answers = request.response?.answers;
    const source = answers && typeof answers === 'object' ? (answers as Record<string, unknown>)[question.id] : request.response;
    if (!source || typeof source !== 'object') {
        return [];
    }
    const {selected, answers: values} = source as Record<string, unknown>;
    const labels = Array.isArray(selected) ? selected : values;
    if (!Array.isArray(labels)) {
        return [];
    }
    return question.options.filter((option) => labels.includes(option.label)).map((option) => option.label);
}
