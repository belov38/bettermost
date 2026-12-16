// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import TurboLogger from '@mattermost/react-native-turbo-log';
import {defineMessages, type IntlShape} from 'react-intl';
import {Alert} from 'react-native';
import Share from 'react-native-share';

import {pathWithPrefix} from '@utils/file';
import {EXCLUDE_THIS_APP_FROM_FILE_SHARE} from '@utils/share_targets';

import type {ReportAProblemMetadata} from '@typings/screens/report_a_problem';

const messages = defineMessages({
    subject: {
        id: 'report_a_problem.email.subject',
        defaultMessage: 'Problem with {siteName} mobile app',
    },
    description: {
        id: 'report_a_problem.email.description',
        defaultMessage: 'Please share a description of the problem with reproduction steps:',
    },
    attachments: {
        id: 'report_a_problem.email.attachments',
        defaultMessage: 'You may also attach the mobile logs and any relevant screen captures.',
    },
    metadata: {
        id: 'report_a_problem.email.metadata',
        defaultMessage: 'App metadata',
    },
    error: {
        id: 'report_a_problem.error.title',
        defaultMessage: 'Error',
    },
});

const buildReport = (intl: IntlShape, metadata: ReportAProblemMetadata, siteName?: string) => ({
    subject: intl.formatMessage(messages.subject, {siteName: siteName || 'Bettermost'}),
    message: [
        intl.formatMessage(messages.description),
        '',
        '',
        intl.formatMessage(messages.attachments),
        '',
        intl.formatMessage(messages.metadata),
        metadataToString(intl, metadata),
    ].join('\n'),
});

export const shareLogs = async (intl: IntlShape, metadata: ReportAProblemMetadata, siteName: string | undefined, reportAProblemMail: string | undefined, excludeLogs: boolean = false) => {
    try {
        const logPaths = await TurboLogger.getLogPaths();
        const attachments = excludeLogs ? [] : logPaths.map((path) => pathWithPrefix('file://', path));
        await Share.open({
            ...buildReport(intl, metadata, siteName),
            email: reportAProblemMail,
            failOnCancel: false,
            urls: attachments.length ? attachments : undefined,
            excludedActivityTypes: EXCLUDE_THIS_APP_FROM_FILE_SHARE,
        });
    } catch (e: unknown) {
        Alert.alert(intl.formatMessage(messages.error), `${e}`);
    }
};

export const emailLogs = async (intl: IntlShape, metadata: ReportAProblemMetadata, siteName: string | undefined, reportAProblemMail: string | undefined, excludeLogs: boolean = false) => {
    try {
        const logPaths = await TurboLogger.getLogPaths();
        const attachments = excludeLogs ? [] : logPaths.map((path) => pathWithPrefix('file://', path));
        await Share.shareSingle({
            social: Share.Social.EMAIL as any, // The type is not correct in the library
            ...buildReport(intl, metadata, siteName),
            email: reportAProblemMail,
            urls: attachments.length ? attachments : undefined,
        });
    } catch (e: unknown) {
        Alert.alert(intl.formatMessage(messages.error), `${e}`);
    }
};

export const getDefaultReportAProblemLink: (isLicensed: boolean) => string = () => {
    return 'https://github.com/belov38/bettermost/issues';
};

export function metadataToString(intl: IntlShape, metadata: ReportAProblemMetadata): string {
    return Object.entries(metadata).
        map(([key, value]) => `${intl.formatMessage(reportAProblemMessages[key as keyof ReportAProblemMetadata])}: ${value}`).
        join('\n');
}

export const reportAProblemMessages = defineMessages({
    currentUserId: {
        id: 'report_a_problem.metadata.currentUserId',
        defaultMessage: 'Current User ID',
    },
    currentTeamId: {
        id: 'report_a_problem.metadata.currentTeamId',
        defaultMessage: 'Current Team ID',
    },
    serverVersion: {
        id: 'report_a_problem.metadata.serverVersion',
        defaultMessage: 'Server Version',
    },
    appVersion: {
        id: 'report_a_problem.metadata.appVersion',
        defaultMessage: 'App Version',
    },
    appPlatform: {
        id: 'report_a_problem.metadata.appPlatform',
        defaultMessage: 'App Platform',
    },
    deviceModel: {
        id: 'report_a_problem.metadata.deviceModel',
        defaultMessage: 'Device Model',
    },
});
