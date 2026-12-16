// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {combineReducers} from 'redux';

import {UserTypes} from 'mattermost-redux/action_types';

import {ActionTypes, ModalIdentifiers} from 'utils/constants';
import {mobileQRLoginKey} from 'utils/mobile_qr_login';

import type {MMAction} from 'types/store';
import type {MobileQRLoginRedeemed} from 'types/store/views';

function redemptions(
    state: Record<string, MobileQRLoginRedeemed> = {},
    action: MMAction,
): Record<string, MobileQRLoginRedeemed> {
    switch (action.type) {
    case ActionTypes.MOBILE_QR_LOGIN_REDEEMED:
        return {
            ...state,
            [mobileQRLoginKey(action.data.sourceSessionId, action.data.codeId)]: action.data,
        };
    case ActionTypes.MODAL_OPEN:
    case ActionTypes.MODAL_CLOSE:
        return action.modalId === ModalIdentifiers.MOBILE_QR_LOGIN ? {} : state;
    case UserTypes.LOGOUT_SUCCESS:
        return {};
    default:
        return state;
    }
}

export default combineReducers({
    redemptions,
});
