// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Tabs share a workstation session. Only old servers identify a sign-in by
// session alone. The public code ID is safe to store, the QR credential is not.
export function mobileQRLoginKey(sourceSessionId: string, codeId?: string): string {
    return codeId ? `${sourceSessionId}:${codeId}` : sourceSessionId;
}
