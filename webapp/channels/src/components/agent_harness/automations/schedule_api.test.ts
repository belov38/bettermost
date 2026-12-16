// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createIntl} from 'react-intl';

import ru from 'i18n/ru.json';
import * as i18n from 'utils/i18n';

import {listAgentSchedules} from './schedule_api';

describe('Schedule API errors', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test.each([
        {locale: 'ru', expected: 'Не удалось выполнить запрос. Код ошибки — 503.'},
        {locale: 'en', expected: 'Request failed (503).'},
    ])('falls back to the localized HTTP status in $locale only for an empty error', async ({locale, expected}) => {
        jest.spyOn(i18n, 'getIntl').mockReturnValue(createIntl({locale, messages: locale === 'ru' ? ru : {}}));
        const error = {ok: false, status: 503, statusText: 'Service Unavailable'};
        global.fetch = jest.fn().
            mockResolvedValueOnce({...error, text: async () => ''}).
            mockResolvedValueOnce({...error, text: async () => JSON.stringify({id: 'schedules.paused', message: 'Server detail'})});

        await expect(listAgentSchedules()).rejects.toMatchObject({statusCode: 503, message: expected});
        await expect(listAgentSchedules()).rejects.toMatchObject({statusCode: 503, serverErrorId: 'schedules.paused', message: 'Server detail'});
    });
});
