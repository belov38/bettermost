// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

function spreadsheetCell(cell: HTMLTableCellElement): string {
    // Copy visible labels, never the HTML or a link's destination. A pasted
    // cell must not introduce another row, a column, or an executable formula.
    const text = (cell.innerText ?? cell.textContent ?? '').
        replace(/[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '').
        replace(/\s+/gu, ' ').trim();
    const isNumber = (/^[+-]?\d+(?:[.,]\d+)?$/u).test(text);
    if (!isNumber && (/^["=+\-@＝＋－＠]/u).test(text)) {
        return "'" + text;
    }
    return text;
}

export function tablesForClipboard(tables: HTMLTableElement[]): string {
    return tables.map((table) => Array.from(table.rows, (row) => Array.from(row.cells, spreadsheetCell).join('\t')).join('\n')).join('\n\n');
}

// Use the same text as a manual selection for short reports and letters.
// Keep the source when rendered text would drop links, list markers or code
// formatting. Only the explicit spreadsheet action should insert column tabs.
export function readableAnswer(post: HTMLElement | null | undefined, fallback: string): string {
    const body = post?.querySelector<HTMLElement>('.AgentPost__markdown > .HighlightCite');
    if (!body || body.querySelector('pre, code, .post-code, img, a, ol, ul, button, [role="button"]')) {
        return fallback;
    }

    return body.innerText?.trim().replace(/\t/g, ' · ') || fallback;
}
