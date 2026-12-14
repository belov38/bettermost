// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {app, ipcMain, webContents} from 'electron';

import {GET_AVAILABLE_LANGUAGES, GET_LANGUAGE_INFORMATION, LANGUAGE_CHANGED} from 'common/communication';
import {Logger} from 'common/log';

import type {Language} from '../../i18n/i18n';
import {languages} from '../../i18n/i18n';

const TRADITIONAL_CHINESE = /^zh-(hant|tw|hk|mo)\b/;

function resolveLanguage(locale: string, available: string[]): string | undefined {
    if (!locale) {
        return undefined;
    }
    const wanted = locale.replace(/_/g, '-').toLowerCase();

    const exact = available.find((value) => value.toLowerCase() === wanted);
    if (exact) {
        return exact;
    }

    const base = wanted.split('-')[0];
    if (base === 'zh') {
        const zh = TRADITIONAL_CHINESE.test(wanted) ? 'zh-TW' : 'zh-CN';
        return available.includes(zh) ? zh : undefined;
    }
    return available.find((value) => value.toLowerCase() === base) ??
        available.find((value) => value.toLowerCase().split('-')[0] === base);
}

export function localizeMessage(s: string, defaultString = '', values: any = {}) {
    let str = i18nManager.currentLanguage.url[s] || defaultString;
    for (const key of Object.keys(values)) {
        str = str.replace(new RegExp(`{${key}}`, 'g'), values[key]);
    }
    return str;
}

const log = new Logger('i18nManager');

export class I18nManager {
    currentLanguage: Language;

    constructor() {
        this.currentLanguage = this.getLanguages().en;

        ipcMain.handle(GET_LANGUAGE_INFORMATION, this.getCurrentLanguage);
        ipcMain.handle(GET_AVAILABLE_LANGUAGES, this.getAvailableLanguages);
    }

    setLocale = (locale: string) => {
        log.debug('setLocale', {locale});

        if (this.isLanguageAvailable(locale)) {
            this.currentLanguage = this.getLanguages()[locale];
            log.info('Set new language', {locale});
            return true;
        }

        log.warn('Failed to set new language', {locale});
        return false;
    };

    /**
     * Shows the language chosen in Settings, or else the system's, or else
     * English, and tells the app's own windows when that changes them.
     */
    useConfiguredLanguage = (appLanguage?: string) => {
        const available = this.getAvailableLanguages();
        const wanted = appLanguage ? [appLanguage] : [app.getLocale(), app.getLocaleCountryCode()];
        const locale = wanted.map((candidate) => resolveLanguage(candidate, available)).find((language) => language && this.isLanguageAvailable(language)) ?? 'en';
        if (this.getLanguages()[locale] === this.currentLanguage) {
            return false;
        }
        this.currentLanguage = this.getLanguages()[locale];
        log.info('Set new language', {locale});
        for (const contents of webContents.getAllWebContents()) {
            if (contents.getURL().startsWith('mattermost-desktop://renderer/')) {
                contents.send(LANGUAGE_CHANGED);
            }
        }
        return true;
    };

    getLanguages = () => {
        return languages;
    };

    getAvailableLanguages = () => {
        return Object.keys(languages);
    };

    isLanguageAvailable = (locale: string) => {
        return Boolean(this.getLanguages()[locale]);
    };

    getCurrentLanguage = () => {
        return this.currentLanguage;
    };
}

const i18nManager = new I18nManager();
export default i18nManager;
