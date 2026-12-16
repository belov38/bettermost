// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import type {RefObject} from 'react';
import {FormattedMessage} from 'react-intl';

import {Checkbox} from '@mattermost/compass-ui/components/checkbox';
import {Radio} from '@mattermost/compass-ui/components/radio';

import type {Theme} from 'mattermost-redux/selectors/entities/preferences';
import type {ActionResult} from 'mattermost-redux/types/actions';

import ExternalLink from 'components/external_link';
import SettingItemMax from 'components/setting_item_max';
import SettingItemMin from 'components/setting_item_min';
import type SettingItemMinComponent from 'components/setting_item_min';

import {Constants} from 'utils/constants';
import {applyTheme} from 'utils/utils';

import type {ModalData} from 'types/actions';

import CustomThemeChooser from './custom_theme_chooser/custom_theme_chooser';
import PremadeThemeChooser from './premade_theme_chooser';
import SkinEditor from './skin_editor';

type Props = {
    currentTeamId: string;
    theme: Theme;
    selected: boolean;
    areAllSectionsInactive: boolean;
    updateSection: (section: string) => void;
    setRequireConfirm?: (requireConfirm: boolean) => void;
    allowedThemes?: string[];
    allowCustomThemes: boolean;
    exceedsThemeLimit?: boolean;
    showAllTeamsCheckbox: boolean;
    applyToAllTeams: boolean;
    actions: {
        saveTheme: (teamId: string, theme: Theme, applyToAllTeams: boolean) => Promise<ActionResult<string[]>>;
        openModal: <P>(modalData: ModalData<P>) => void;
    };
};

type State = {
    isSaving: boolean;
    type: string;
    showAllTeamsCheckbox: boolean;
    applyToAllTeams: boolean;
    saveFailed: boolean;
    retainedTeams: string[];
    theme: Theme;
};

export default class ThemeSetting extends React.PureComponent<Props, State> {
    minRef: RefObject<SettingItemMinComponent | null>;
    originalTheme: Theme;
    constructor(props: Props) {
        super(props);

        this.state = {
            ...this.getStateFromProps(props),
            isSaving: false,
            saveFailed: false,
        };

        this.originalTheme = Object.assign({}, this.state.theme);
        this.minRef = React.createRef();
    }

    componentDidUpdate(prevProps: Props) {
        if (prevProps.selected && !this.props.selected) {
            this.resetFields();
        }
        if (prevProps.selected && !this.props.selected && this.props.areAllSectionsInactive) {
            this.focusEditButton();
        }
    }

    componentWillUnmount() {
        if (this.props.selected) {
            applyTheme(this.props.theme, this.props.allowedThemes);
        }
    }

    getStateFromProps(props = this.props): State {
        const theme = {...props.theme};
        if (!theme.codeTheme) {
            theme.codeTheme = Constants.DEFAULT_CODE_THEME;
        }

        return {
            theme,
            type: theme.type || 'premade',
            showAllTeamsCheckbox: props.showAllTeamsCheckbox,
            applyToAllTeams: props.applyToAllTeams,
            saveFailed: false,
            retainedTeams: [],
            isSaving: false,
        };
    }

    focusEditButton(): void {
        this.minRef.current?.focus();
    }

    submitTheme = async (): Promise<void> => {
        const {theme, applyToAllTeams} = this.state;
        if (applyToAllTeams && this.props.exceedsThemeLimit) {
            this.setState({saveFailed: true});
            return;
        }
        const teamId = applyToAllTeams ? '' : this.props.currentTeamId;
        this.setState({isSaving: true, saveFailed: false, retainedTeams: []});

        const {data: retainedTeams} = await this.props.actions.saveTheme(teamId, theme, applyToAllTeams);
        if (!retainedTeams) {
            this.setState({isSaving: false, saveFailed: true});
            return;
        }
        if (retainedTeams.length) {
            this.resetFields();
            this.setState({retainedTeams, applyToAllTeams: false});
            return;
        }

        this.props.setRequireConfirm?.(false);
        this.originalTheme = Object.assign({}, this.state.theme);
        this.props.updateSection('');
        this.setState({isSaving: false});
    };

    updateTheme = (theme: Theme): void => {
        const themeChanged = Object.keys({...this.originalTheme, ...theme}).some((field) => theme[field] !== this.originalTheme[field]);
        this.props.setRequireConfirm?.(themeChanged);

        this.setState({theme});
        applyTheme(theme, this.props.allowedThemes);
    };

    updateType = (type: string): void => this.setState({type});

    resetFields = (): void => {
        const state = this.getStateFromProps();
        this.originalTheme = {...state.theme};
        this.setState(state);

        applyTheme(state.theme, this.props.allowedThemes);

        this.props.setRequireConfirm?.(false);
    };

    handleUpdateSection = (section: string): void => this.props.updateSection(section);

    render() {
        const serverError = this.state.retainedTeams.length > 0 ? (
            <FormattedMessage
                id='user.settings.display.theme.retainedTeams'
                defaultMessage='Default theme saved. These teams kept their recently changed themes: {teams}.'
                values={{teams: this.state.retainedTeams.join(', ')}}
            />
        ) : this.state.saveFailed && (
            <FormattedMessage
                id='user.settings.display.theme.saveError'
                defaultMessage='Could not apply the theme. Please try again.'
            />
        );

        const displayCustom = this.state.type === 'custom';

        let custom;
        let premade;
        if (displayCustom && this.props.allowCustomThemes) {
            custom = (
                <div key='customThemeChooser'>
                    <CustomThemeChooser
                        theme={this.state.theme}
                        updateTheme={this.updateTheme}
                    />
                </div>
            );
        } else {
            premade = (
                <div key='premadeThemeChooser'>
                    <br/>
                    {this.props.allowCustomThemes && (
                        <SkinEditor
                            theme={this.state.theme}
                            allowed={this.props.allowedThemes || []}
                            updateTheme={this.updateTheme}
                        />
                    )}
                    <PremadeThemeChooser
                        theme={this.state.theme}
                        updateTheme={this.updateTheme}
                    />
                </div>
            );
        }

        let themeUI;
        if (this.props.selected) {
            const inputs = [];

            if (this.props.allowCustomThemes) {
                inputs.push(
                    <div
                        key='premadeCustom'
                        className='settings-radio-group-inline'
                    >
                        <Radio
                            id='standardThemes'
                            name='theme'
                            value='premade'
                            checked={!displayCustom}
                            onChange={() => this.updateType('premade')}
                        >
                            <FormattedMessage
                                id='user.settings.display.theme.premadeThemes'
                                defaultMessage='Premade Themes'
                            />
                        </Radio>
                        <Radio
                            id='customThemes'
                            name='theme'
                            value='custom'
                            checked={displayCustom}
                            onChange={() => this.updateType('custom')}
                        >
                            <FormattedMessage
                                id='user.settings.display.theme.customTheme'
                                defaultMessage='Custom Theme'
                            />
                        </Radio>
                    </div>,
                );

                inputs.push(premade, custom);

                inputs.push(
                    <div key='otherThemes'>
                        <br/>
                        <ExternalLink
                            id='otherThemes'
                            href='http://docs.mattermost.com/help/settings/theme-colors.html#custom-theme-examples'
                            location='user_settings_theme'
                        >
                            <FormattedMessage
                                id='user.settings.display.theme.otherThemes'
                                defaultMessage='See other themes'
                            />
                        </ExternalLink>
                    </div>,
                );
            } else {
                inputs.push(premade);
            }

            let allTeamsCheckbox = null;
            if (this.state.showAllTeamsCheckbox || this.props.exceedsThemeLimit) {
                allTeamsCheckbox = (
                    <div className='checkbox no-padding user-settings__submit-checkbox'>
                        <Checkbox
                            id='applyThemeToAllTeams'
                            disabled={this.state.isSaving || (this.props.exceedsThemeLimit && !this.state.applyToAllTeams)}
                            checked={this.state.applyToAllTeams}
                            onChange={(e) => this.setState({applyToAllTeams: e.target.checked})}
                        >
                            <FormattedMessage
                                id='user.settings.display.theme.applyToAllTeams'
                                defaultMessage='Apply new theme to all my teams'
                            />
                        </Checkbox>
                        {this.props.exceedsThemeLimit && (
                            <FormattedMessage
                                id='user.settings.display.theme.limit'
                                defaultMessage='You have more than 100 team themes. Leave this option unchecked to save for the current team only.'
                            />
                        )}
                    </div>
                );
            }

            themeUI = (
                <SettingItemMax
                    title={
                        <FormattedMessage
                            id='user.settings.display.theme.title'
                            defaultMessage='Theme'
                        />
                    }
                    inputs={
                        <fieldset disabled={this.state.isSaving}>
                            <legend className='hidden-label'>
                                <FormattedMessage
                                    id='user.settings.display.theme.title'
                                    defaultMessage='Theme'
                                />
                            </legend>
                            <div>
                                {inputs}
                            </div>
                        </fieldset>
                    }
                    submitExtra={allTeamsCheckbox}
                    submit={this.submitTheme}
                    disableEnterSubmit={true}
                    saving={this.state.isSaving}
                    serverError={serverError}
                    isFullWidth={true}
                    updateSection={this.handleUpdateSection}
                />
            );
        } else {
            themeUI = (
                <SettingItemMin
                    title={
                        <FormattedMessage
                            id='user.settings.display.theme.title'
                            defaultMessage='Theme'
                        />
                    }
                    describe={
                        <FormattedMessage
                            id='user.settings.display.theme.describe'
                            defaultMessage='Open to manage your theme'
                        />
                    }
                    section={'theme'}
                    updateSection={this.handleUpdateSection}
                    ref={this.minRef}
                />
            );
        }

        return themeUI;
    }
}
