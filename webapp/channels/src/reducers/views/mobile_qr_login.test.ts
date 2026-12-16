// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {UserTypes} from 'mattermost-redux/action_types';

import {ActionTypes, ModalIdentifiers} from 'utils/constants';

import reducer from './mobile_qr_login';

describe('reducers/views/mobile_qr_login', () => {
    const redeemedA = {sourceSessionId: 'source_a', sessionId: 'new_a', platform: 'iPhone', os: 'iOS 18'};
    const redeemedB = {sourceSessionId: 'source_b', sessionId: 'new_b', platform: 'Android', os: 'Android 15'};
    const withRedeemed = reducer(undefined, {type: ActionTypes.MOBILE_QR_LOGIN_REDEEMED, data: redeemedA});

    test('starts empty', () => {
        expect(reducer(undefined, {type: 'unknown'})).toEqual({redemptions: {}});
    });

    test('stores redeemed event data by phone session across multiple workstations', () => {
        expect(withRedeemed).toEqual({redemptions: {new_a: redeemedA}});

        const withBoth = reducer(withRedeemed, {type: ActionTypes.MOBILE_QR_LOGIN_REDEEMED, data: redeemedB});
        expect(withBoth).toEqual({
            redemptions: {
                new_a: redeemedA,
                new_b: redeemedB,
            },
        });
    });

    test('stores both phone sessions from one workstation and deduplicates repeat notifications', () => {
        const next = {...redeemedA, sessionId: 'another_phone'};
        const both = reducer(withRedeemed, {type: ActionTypes.MOBILE_QR_LOGIN_REDEEMED, data: next});
        const replayed = reducer(both, {type: ActionTypes.MOBILE_QR_LOGIN_REDEEMED, data: redeemedA});
        expect(Object.values(replayed.redemptions)).toEqual([redeemedA, next]);
    });

    test('retains independent code confirmations from a shared session until the modal closes', () => {
        const first = {...redeemedA, codeId: 'one'};
        const second = {...redeemedA, codeId: 'two', sessionId: 'another_mobile_device'};
        const withFirst = reducer(undefined, {type: ActionTypes.MOBILE_QR_LOGIN_REDEEMED, data: first});
        const withBoth = reducer(withFirst, {type: ActionTypes.MOBILE_QR_LOGIN_REDEEMED, data: second});
        expect(Object.values(withBoth.redemptions)).toEqual([first, second]);
        expect(reducer(withBoth, {type: ActionTypes.MODAL_CLOSE, modalId: ModalIdentifiers.MOBILE_QR_LOGIN}).redemptions).toEqual({});
    });

    test.each([
        [ActionTypes.MODAL_OPEN, ModalIdentifiers.MOBILE_QR_LOGIN, {}],
        [ActionTypes.MODAL_CLOSE, ModalIdentifiers.MOBILE_QR_LOGIN, {}],
        [ActionTypes.MODAL_OPEN, 'other_modal', {new_a: redeemedA}],
        [ActionTypes.MODAL_CLOSE, 'other_modal', {new_a: redeemedA}],
    ])('%s of %s leaves redemptions as %j', (type, modalId, expected) => {
        expect(reducer(withRedeemed, {type, modalId}).redemptions).toEqual(expected);
    });

    test('clears on logout', () => {
        expect(reducer(withRedeemed, {type: UserTypes.LOGOUT_SUCCESS}).redemptions).toEqual({});
    });
});
