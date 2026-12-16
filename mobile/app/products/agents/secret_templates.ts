// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentSecretTemplate} from '@agents/types';

export type SecretTemplateGroup = {
    name: string;
    templates: AgentSecretTemplate[];
};

// groupSecretTemplates keeps the admin's order: groups appear in the order of their first template.
export function groupSecretTemplates(templates: AgentSecretTemplate[]): SecretTemplateGroup[] {
    const groups: SecretTemplateGroup[] = [];
    const byName = new Map<string, SecretTemplateGroup>();
    for (const t of templates) {
        const name = t.group?.trim() ?? '';
        let group = byName.get(name);
        if (!group) {
            group = {name, templates: []};
            byName.set(name, group);
            groups.push(group);
        }
        group.templates.push(t);
    }
    return groups;
}

// matchesSecretTemplatePattern mirrors the server's whole-value check. Patterns use Go RE2
// syntax; when JavaScript cannot compile one, the server still validates the value.
export function matchesSecretTemplatePattern(pattern: string | undefined, value: string): boolean {
    if (!pattern) {
        return true;
    }
    let re: RegExp;
    try {
        re = new RegExp(`^(?:${pattern})$`, 'u');
    } catch {
        return true;
    }
    return re.test(value);
}
