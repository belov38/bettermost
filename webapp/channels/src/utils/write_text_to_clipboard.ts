// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

export async function writeTextToClipboard(text: string): Promise<boolean> {
    if (navigator.clipboard) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            return false;
        }
    }

    const textField = document.createElement('textarea');
    textField.value = text;
    textField.style.position = 'fixed';
    textField.style.opacity = '0';
    document.body.appendChild(textField);
    textField.select();

    let success = false;
    try {
        success = document.execCommand('copy');
    } catch {
        success = false;
    }
    textField.remove();
    return success;
}
