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
        expect(reducer(undefined, {type: 'unknown'})).toEqual({redeemedBySourceSessionId: {}});
    });

    test('stores redeemed event data keyed by sourceSessionId without erasing other source sessions', () => {
        expect(withRedeemed).toEqual({redeemedBySourceSessionId: {source_a: redeemedA}});

        const withBoth = reducer(withRedeemed, {type: ActionTypes.MOBILE_QR_LOGIN_REDEEMED, data: redeemedB});
        expect(withBoth).toEqual({
            redeemedBySourceSessionId: {
                source_a: redeemedA,
                source_b: redeemedB,
            },
        });
    });

    test.each([
        [ActionTypes.MODAL_OPEN, ModalIdentifiers.MOBILE_QR_LOGIN, {}],
        [ActionTypes.MODAL_CLOSE, ModalIdentifiers.MOBILE_QR_LOGIN, {}],
        [ActionTypes.MODAL_OPEN, 'other_modal', {source_a: redeemedA}],
        [ActionTypes.MODAL_CLOSE, 'other_modal', {source_a: redeemedA}],
    ])('%s of %s leaves redeemedBySourceSessionId as %j', (type, modalId, expected) => {
        expect(reducer(withRedeemed, {type, modalId}).redeemedBySourceSessionId).toEqual(expected);
    });

    test('clears on logout', () => {
        expect(reducer(withRedeemed, {type: UserTypes.LOGOUT_SUCCESS}).redeemedBySourceSessionId).toEqual({});
    });
});
