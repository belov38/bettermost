// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Mobile login links contain a one-time credential. Check before URL normalization,
// including when a company hosts Bettermost under a subpath or the scheme is omitted.
export function isMobileQRLoginLink(value: string | URL): boolean {
    const path = value.toString().trim().split(/[?#]/, 1)[0];
    return (/\/login\/mobile_qr\/?$/i).test(path);
}
