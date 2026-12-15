// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState, useEffect, useRef} from 'react';
import type {ChangeEvent} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {CSSTransition} from 'react-transition-group';

import {Illustration} from '@mattermost/compass-ui/components/illustration';
import OfficeSvg from '@mattermost/compass-ui/illustrations/office';
import type {Team} from '@mattermost/types/teams';

import {getTeams} from 'mattermost-redux/actions/teams';
import {getActiveTeamsList} from 'mattermost-redux/selectors/entities/teams';

import QuickInput from 'components/quick_input';

import Constants from 'utils/constants';
import {teamNameToUrl} from 'utils/url';

import Description from './description';
import OrganizationStatus, {TeamApiError} from './organization_status';
import PageBody from './page_body';
import PageLine from './page_line';
import {Animations, mapAnimationReasonToClass} from './steps';
import type {Form, PreparingWorkspacePageProps} from './steps';
import Title from './title';

import './organization.scss';

type Props = PreparingWorkspacePageProps & {
    organization: Form['organization'];
    setOrganization: (organization: Form['organization']) => void;
    className?: string;
    createTeam: (OrganizationName: string) => Promise<{error: string | null; newTeam: Team | null | undefined}>;
    updateTeam: (teamToUpdate: Partial<Team> & {id: string}) => Promise<{error: string | null; updatedTeam: Team | null}>;
    setInviteId: (inviteId: string) => void;
};

const Organization = (props: Props) => {
    const {formatMessage} = useIntl();
    const dispatch = useDispatch();

    const [triedNext, setTriedNext] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [teamApiError, setTeamApiError] = useState<typeof TeamApiError | null>(null);
    const nodeRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(undefined);
    const validation = teamNameToUrl(props.organization || '');

    const teams = useSelector(getActiveTeamsList);
    useEffect(() => {
        if (!teams) {
            dispatch(getTeams(0, 60));
        }
    }, [teams]);

    // Each returns true when the step may advance.
    const updateTeamNameFromOrgName = async (name: string): Promise<boolean> => {
        const currentTeam = teams[0];
        if (!currentTeam || name === currentTeam.display_name) {
            return true;
        }
        const {error} = await props.updateTeam({id: currentTeam.id, display_name: name});
        return error === null;
    };

    const createTeamFromOrgName = async (name: string): Promise<boolean> => {
        const {error, newTeam} = await props.createTeam(name);
        if (error !== null || newTeam == null) {
            props.setInviteId('');
            return false;
        }
        props.setInviteId(newTeam.invite_id);
        return true;
    };

    const handleOnChange = (e: ChangeEvent<HTMLInputElement>) => {
        props.setOrganization(e.target.value);
        setTeamApiError(null);
    };

    const onNext = async (e?: React.KeyboardEvent | React.MouseEvent) => {
        if (e && (e as React.KeyboardEvent).key) {
            if ((e as React.KeyboardEvent).key !== Constants.KeyCodes.ENTER[0]) {
                return;
            }
        }
        if (submitting) {
            return;
        }
        if (!triedNext) {
            setTriedNext(true);
        }
        setTeamApiError(null);

        // Stay on this step and show the status instead of finishing setup without a team.
        const name = (props.organization || '').trim();
        if (validation.error || !name) {
            return;
        }

        // if there is already a team, maybe because a page reload, then just update the teamname
        const thereIsAlreadyATeam = teams.length > 0;

        setSubmitting(true);
        let succeeded = false;
        try {
            succeeded = thereIsAlreadyATeam ? await updateTeamNameFromOrgName(name) : await createTeamFromOrgName(name);
        } catch {
            succeeded = false;
        }
        setSubmitting(false);

        if (!succeeded) {
            setTeamApiError(TeamApiError);
            return;
        }
        props.next?.();
    };

    let className = 'Organization-body';
    if (props.className) {
        className += ' ' + props.className;
    }
    return (

        <CSSTransition
            in={props.show}
            nodeRef={nodeRef}
            timeout={Animations.PAGE_SLIDE}
            classNames={mapAnimationReasonToClass('Organization', props.transitionDirection)}
            mountOnEnter={true}
            unmountOnExit={true}
        >
            <div
                ref={nodeRef}
                className={className}
            >
                <div className='Organization-right-col'>
                    <div className='Organization-form-wrapper'>
                        <div className='Organization__progress-path'>
                            <Illustration
                                width='180px'
                                height='139px'
                            >
                                <OfficeSvg/>
                            </Illustration>
                            <PageLine
                                style={{
                                    marginTop: '5px',
                                    height: 'calc(50vh)',
                                }}
                                noLeft={true}
                            />
                        </div>
                        <div className='Organization__content'>
                            {props.previous}
                            <Title>
                                <FormattedMessage
                                    id={'onboarding_wizard.organization.title'}
                                    defaultMessage='What’s the name of your organization?'
                                />
                            </Title>
                            <Description>
                                <FormattedMessage
                                    id={'onboarding_wizard.organization.description'}
                                    defaultMessage='We’ll use this to help personalize your workspace.'
                                />
                            </Description>
                            <PageBody>
                                <QuickInput
                                    placeholder={
                                        formatMessage({
                                            id: 'onboarding_wizard.organization.placeholder',
                                            defaultMessage: 'Organization name',
                                        })
                                    }
                                    className='Organization__input'
                                    value={props.organization || ''}
                                    onChange={(e) => handleOnChange(e)}
                                    onKeyUp={onNext}
                                    disabled={submitting}
                                    autoFocus={true}
                                    ref={inputRef as unknown as any}
                                />
                                {triedNext ? <OrganizationStatus error={validation.error || teamApiError}/> : null}
                            </PageBody>
                            <button
                                className='primary-button'
                                data-testid='continue'
                                onClick={onNext}
                                disabled={!props.organization || submitting}
                            >
                                <FormattedMessage
                                    id={'onboarding_wizard.next'}
                                    defaultMessage='Continue'
                                />
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </CSSTransition>
    );
};
export default Organization;
