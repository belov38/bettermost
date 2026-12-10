// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {AdminConfig, ClientLicense} from '@mattermost/types/config';

import {RESOURCE_KEYS} from 'mattermost-redux/constants/permissions_sysconsole';

import {renderWithContext, screen} from 'tests/react_testing_utils';
import {LicenseSkus} from 'utils/constants';

import AdminDefinition from './admin_definition';
import BlockableLink from './blockable_link';
import SchemaAdminSettings from './schema_admin_settings';
import type {AdminDefinitionConfigSchemaSection, AdminDefinitionSetting, AdminDefinitionSubSectionSchema, Check, ConsoleAccess} from './types';

describe('AdminDefinition - Mobile QR Login Settings', () => {
    const unlicensed = {
        IsLicensed: 'false',
    } as ClientLicense;

    const professionalLicense = {
        IsLicensed: 'true',
        SkuShortName: LicenseSkus.Professional,
    } as ClientLicense;

    const enterpriseLicense = {
        IsLicensed: 'true',
        SkuShortName: LicenseSkus.Enterprise,
    } as ClientLicense;

    const enterpriseAdvancedLicense = {
        IsLicensed: 'true',
        SkuShortName: LicenseSkus.EnterpriseAdvanced,
    } as ClientLicense;

    const readAccess = {
        read: {[RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY]: true},
        write: {},
    } as unknown as ConsoleAccess;

    const noReadAccess = {
        read: {[RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY]: false},
        write: {},
    } as unknown as ConsoleAccess;

    const fullAccess = {
        read: {[RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY]: true},
        write: {[RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY]: true},
    } as unknown as ConsoleAccess;

    const getSections = (): AdminDefinitionConfigSchemaSection[] => {
        const mobileSecurity = AdminDefinition.environment.subsections.mobile_security;
        return mobileSecurity.schema && 'sections' in mobileSecurity.schema ? mobileSecurity.schema.sections ?? [] : [];
    };

    const getSection = (key: string) => getSections().find((section) => section.key === key);

    const getSettings = () => getSection('MobileSecuritySettings.MobileQRLogin')?.settings ?? [];

    const getSetting = (key: string) => getSettings().find((s: AdminDefinitionSetting) => s.key === key);

    const state = (enabled: boolean) => ({'ServiceSettings.EnableMobileQRLogin': enabled});

    const evalCheck = (
        check: Check | undefined,
        license?: ClientLicense,
        consoleAccess: ConsoleAccess = fullAccess,
        config: Partial<AdminConfig> = {},
        stateObj: Record<string, unknown> = {},
    ) => {
        if (typeof check !== 'function') {
            return Boolean(check);
        }
        return check(config, stateObj, license, true, consoleAccess, undefined, false);
    };

    const isDisabled = (setting: AdminDefinitionSetting | undefined, enabled: boolean, writeAccess: boolean) => {
        const consoleAccess = {read: {}, write: {[RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY]: writeAccess}} as never;
        const fn = setting?.isDisabled;
        if (typeof fn !== 'function') {
            return Boolean(fn);
        }
        return fn({} as Partial<AdminConfig>, state(enabled), undefined, true, consoleAccess, undefined, false);
    };

    test('defines the enable toggle and the expiry number', () => {
        expect(getSetting('ServiceSettings.EnableMobileQRLogin')?.type).toBe('bool');
        expect(getSetting('ServiceSettings.MobileQRLoginTokenExpirySeconds')?.type).toBe('number');
    });

    test('expiry is disabled until the feature is enabled', () => {
        const expiry = getSetting('ServiceSettings.MobileQRLoginTokenExpirySeconds');

        expect(isDisabled(expiry, false, true)).toBe(true);
        expect(isDisabled(expiry, true, true)).toBe(false);
    });

    test('both settings are read-only without write access to Mobile Security', () => {
        expect(isDisabled(getSetting('ServiceSettings.EnableMobileQRLogin'), true, false)).toBe(true);
        expect(isDisabled(getSetting('ServiceSettings.EnableMobileQRLogin'), true, true)).toBe(false);
        expect(isDisabled(getSetting('ServiceSettings.MobileQRLoginTokenExpirySeconds'), true, false)).toBe(true);
    });

    test.each([
        [60, true],
        [90, true],
        [120, true],
        [59, false],
        [121, false],
    ])('expiry of %s seconds validity is %s', (value, valid) => {
        const setting = getSetting('ServiceSettings.MobileQRLoginTokenExpirySeconds');
        const validate = setting && 'validate' in setting ? setting.validate : undefined;

        expect(validate?.(value).isValid()).toBe(valid);
    });

    test('mobile_security is visible when unlicensed with read permission and hidden without permission', () => {
        const mobileSecurity = AdminDefinition.environment.subsections.mobile_security;

        expect(evalCheck(mobileSecurity.isHidden, unlicensed, readAccess)).toBe(false);
        expect(evalCheck(mobileSecurity.isHidden, undefined, readAccess)).toBe(false);
        expect(evalCheck(mobileSecurity.isHidden, unlicensed, noReadAccess)).toBe(true);
        expect(evalCheck(mobileSecurity.isHidden, enterpriseLicense, noReadAccess)).toBe(true);
    });

    test('mobile_security_feature_discovery is hidden to avoid a duplicate upsell sidebar item', () => {
        const discovery = AdminDefinition.environment.subsections.mobile_security_feature_discovery;

        expect(discovery.isHidden).toBe(true);
    });

    test('MobileSecuritySettings.General is hidden when unlicensed and visible with Enterprise license', () => {
        const general = getSection('MobileSecuritySettings.General');
        expect(general).toBeDefined();

        expect(evalCheck(general?.isHidden, unlicensed)).toBe(true);
        expect(evalCheck(general?.isHidden, undefined)).toBe(true);
        expect(evalCheck(general?.isHidden, professionalLicense)).toBe(true);
        expect(evalCheck(general?.isHidden, enterpriseLicense)).toBe(false);
    });

    test('MobileSecuritySettings.Intune is hidden when unlicensed and visible with EnterpriseAdvanced license', () => {
        const intune = getSection('MobileSecuritySettings.Intune');
        expect(intune).toBeDefined();

        expect(evalCheck(intune?.isHidden, unlicensed)).toBe(true);
        expect(evalCheck(intune?.isHidden, undefined)).toBe(true);
        expect(evalCheck(intune?.isHidden, enterpriseLicense)).toBe(true);
        expect(evalCheck(intune?.isHidden, enterpriseAdvancedLicense)).toBe(false);
    });

    test('MobileSecuritySettings.MobileQRLogin uses a translatable title, Bettermost help text, and BlockableLink to Session Lengths', () => {
        const section = getSection('MobileSecuritySettings.MobileQRLogin');
        expect(section).toBeDefined();
        expect(section?.isHidden).toBeUndefined();
        expect(section?.title).toEqual({
            id: 'admin.mobileSecurity.sections.mobileQRLogin.title',
            defaultMessage: 'Sign in from a workstation',
        });
        expect(section?.description).toEqual(expect.objectContaining({
            id: 'admin.mobileSecurity.sections.mobileQRLogin.description',
        }));

        const enableSetting = getSetting('ServiceSettings.EnableMobileQRLogin');
        expect(enableSetting?.help_text).toEqual(expect.objectContaining({
            id: 'admin.mobileSecurity.mobileQRLogin.enableDescription',
        }));
        const helpText = enableSetting?.help_text as {defaultMessage?: string};
        expect(helpText.defaultMessage).toContain('Bettermost mobile app');
        expect(helpText.defaultMessage).not.toContain('Mattermost');

        const sessionLengthsLink = enableSetting?.help_text_values?.sessionLengths;
        expect(sessionLengthsLink).toBeDefined();
        expect(sessionLengthsLink.type).toBe(BlockableLink);
        expect(sessionLengthsLink.props.to).toBe('/admin_console/environment/session_lengths');
    });

    test('renders only MobileQRLogin section with Bettermost branding when unlicensed', () => {
        const schema = AdminDefinition.environment.subsections.mobile_security.schema as AdminDefinitionSubSectionSchema;

        renderWithContext(
            <SchemaAdminSettings
                cloud={{} as never}
                consoleAccess={fullAccess}
                editRole={jest.fn()}
                enterpriseReady={false}
                isCurrentUserSystemAdmin={true}
                isDisabled={false}
                license={unlicensed}
                roles={{}}
                setNavigationBlocked={jest.fn()}
                config={{
                    FeatureFlags: {
                        MobileEphemeralMode: false,
                    },
                    ServiceSettings: {
                        EnableMobileQRLogin: true,
                        MobileQRLoginTokenExpirySeconds: 90,
                    },
                } as unknown as Partial<AdminConfig>}
                environmentConfig={{}}
                schema={schema}
                patchConfig={jest.fn()}
            />,
        );

        expect(screen.getByRole('heading', {name: 'Sign in from a workstation'})).toBeInTheDocument();
        expect(screen.getByText('Enable Mobile Sign-In by QR Code:')).toBeInTheDocument();
        expect(screen.getByText('QR Code Expiry (seconds):')).toBeInTheDocument();
        expect(screen.getByText(/opens the Bettermost mobile app/)).toBeInTheDocument();
        expect(screen.getByRole('link', {name: 'Session Lengths'})).toHaveAttribute('href', '/admin_console/environment/session_lengths');

        expect(screen.queryByRole('heading', {name: 'General Mobile Security'})).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', {name: 'Microsoft Intune'})).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', {name: 'Mobile Ephemeral Mode'})).not.toBeInTheDocument();
        expect(screen.queryByText(/Contact sales/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/Mattermost/)).not.toBeInTheDocument();
    });
});
