// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {Team} from '@mattermost/types/teams';
import type {UserProfile} from '@mattermost/types/users';

import deepFreeze from 'mattermost-redux/utils/deep_freeze';

import {fireEvent, renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';
import {generateId} from 'utils/utils';

import {InviteType} from './invite_as';
import InviteView from './invite_view';
import type {Props} from './invite_view';

jest.mock('components/common/hooks/useAccessControlAttributes', () => ({
    __esModule: true,
    EntityType: {Channel: 'channel', Team: 'team'},
    default: jest.fn(() => ({
        attributeTags: ['Engineering'],
        structuredAttributes: [{name: 'Department', values: ['Engineering']}],
        loading: false,
        error: null,
        fetchAttributes: jest.fn(),
    })),
}));

const defaultProps: Props = deepFreeze({
    setInviteAs: jest.fn(),
    inviteType: InviteType.MEMBER,
    titleClass: 'title',

    invite: jest.fn(),
    onChannelsChange: jest.fn(),
    onChannelsInputChange: jest.fn(),
    onClose: jest.fn(),
    currentTeam: {} as Team,
    currentChannel: {
        display_name: 'some_channel',
    },
    setCustomMessage: jest.fn(),
    toggleCustomMessage: jest.fn(),
    channelsLoader: jest.fn(),
    regenerateTeamInviteId: jest.fn(),
    isAdmin: false,
    membershipPolicyEnforced: false,
    membershipPolicyStrict: false,
    usersLoader: jest.fn(),
    onChangeUsersEmails: jest.fn(),
    isCloud: false,
    emailInvitationsEnabled: true,
    onUsersInputChange: jest.fn(),
    headerClass: '',
    footerClass: '',
    canInviteGuests: true,
    canAddUsers: true,

    customMessage: {
        message: '',
        open: false,
    },
    sending: false,
    inviteChannels: {
        channels: [],
        search: '',
    },
    usersEmails: [],
    usersEmailsSearch: '',
    townSquareDisplayName: '',
    canInviteGuestsWithMagicLink: false,
    useGuestMagicLink: false,
    toggleGuestMagicLink: jest.fn(),
    lockProfileFieldsForEmailUsers: 'none',
    profiles: {},
    onProfileChange: jest.fn(),
});

let props = defaultProps;

describe('InviteView', () => {
    const state = {
        entities: {
            admin: {
                prevTrialLicense: {
                    IsLicensed: 'true',
                },
            },
            general: {
                config: {
                    BuildEnterpriseReady: 'true',
                },
                license: {
                    IsLicensed: 'true',
                    Cloud: 'true',
                    Id: generateId(),
                },
            },
            cloud: {
                subscription: {
                    is_free_trial: 'false',
                    trial_end_at: 0,
                },
            },
            users: {
                currentUserId: 'current_user_id',
                profiles: {
                    current_user_id: {roles: 'system_user'},
                },
            },
            roles: {
                roles: {
                    system_user: {
                        permissions: [],
                    },
                },
            },
            preferences: {
                myPreferences: {},
            },
            limits: {
                serverLimits: {},
            },
        },
    };

    beforeEach(() => {
        props = defaultProps;
    });

    function renderControlledInviteView(overrideProps: Partial<Props> = {}) {
        const onChangeUsersEmails = jest.fn();
        const onUsersInputChange = jest.fn();
        const usersLoader = jest.fn().mockImplementation((_search: string, callback: (users: UserProfile[]) => void) => {
            callback([]);
            return Promise.resolve([]);
        });

        const Wrapper = () => {
            const [usersEmails, setUsersEmails] = React.useState<Array<UserProfile | string>>([]);
            const [usersEmailsSearch, setUsersEmailsSearch] = React.useState('');

            return (
                <InviteView
                    {...defaultProps}
                    {...overrideProps}
                    usersLoader={usersLoader}
                    usersEmails={usersEmails}
                    usersEmailsSearch={usersEmailsSearch}
                    onChangeUsersEmails={(nextUsersEmails) => {
                        onChangeUsersEmails(nextUsersEmails);
                        setUsersEmails(nextUsersEmails);
                    }}
                    onUsersInputChange={(nextUsersEmailsSearch) => {
                        onUsersInputChange(nextUsersEmailsSearch);
                        setUsersEmailsSearch(nextUsersEmailsSearch);
                    }}
                />
            );
        };

        return {
            ...renderWithContext(<Wrapper/>, state),
            onChangeUsersEmails,
            onUsersInputChange,
            usersLoader,
        };
    }

    it('calls onClose when the header close control is clicked', async () => {
        const onClose = jest.fn();
        renderWithContext(
            <InviteView
                {...props}
                onClose={onClose}
            />,
            state,
        );

        await userEvent.click(screen.getByRole('button', {name: 'Close'}));

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('shows InviteAs component when user can choose to invite guests or users', async () => {
        renderWithContext(
            <InviteView {...props}/>,
            state,
        );
        expect(screen.getByText('Invite as')).toBeInTheDocument();
    });

    it('hides InviteAs component when user can not choose members option', async () => {
        props = {
            ...defaultProps,
            canAddUsers: false,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        expect(screen.queryByText('Invite as')).not.toBeInTheDocument();
    });

    it('hides InviteAs component when user can not choose guests option', async () => {
        props = {
            ...defaultProps,
            canInviteGuests: false,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );
        expect(screen.queryByText('Invite as')).not.toBeInTheDocument();
    });

    it('shows guest magic link checkbox when inviting guests and guest magic link is enabled', async () => {
        props = {
            ...defaultProps,
            inviteType: InviteType.GUEST,
            canInviteGuestsWithMagicLink: true,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        expect(screen.getByTestId('InviteView__guestMagicLinkCheckbox')).toBeInTheDocument();
    });

    it('hides guest magic link checkbox when inviting members', async () => {
        props = {
            ...defaultProps,
            inviteType: InviteType.MEMBER,
            canInviteGuestsWithMagicLink: true,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        expect(screen.queryByTestId('InviteView__guestMagicLinkCheckbox')).not.toBeInTheDocument();
    });

    it('hides guest magic link checkbox when guest magic link is not enabled', async () => {
        props = {
            ...defaultProps,
            inviteType: InviteType.GUEST,
            canInviteGuestsWithMagicLink: false,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        expect(screen.queryByTestId('InviteView__guestMagicLinkCheckbox')).not.toBeInTheDocument();
    });

    it('calls toggleGuestMagicLink when checkbox is clicked', async () => {
        const toggleGuestMagicLink = jest.fn();
        props = {
            ...defaultProps,
            inviteType: InviteType.GUEST,
            canInviteGuestsWithMagicLink: true,
            toggleGuestMagicLink,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        const checkbox = screen.getByTestId('InviteView__guestMagicLinkCheckbox');
        await userEvent.click(checkbox);

        expect(toggleGuestMagicLink).toHaveBeenCalledTimes(1);
    });

    it('keeps pasted invalid text as draft and leaves invite disabled', async () => {
        const user = userEvent.setup();
        const {onChangeUsersEmails, onUsersInputChange, usersLoader} = renderControlledInviteView();

        const input = screen.getByRole('combobox', {name: 'Invite People'});
        await user.click(input);
        await user.paste('unknownperson');

        await waitFor(() => {
            expect(onUsersInputChange).toHaveBeenCalledWith('unknownperson');
        });

        expect(onChangeUsersEmails).not.toHaveBeenCalledWith([expect.anything()]);
        expect(usersLoader).toHaveBeenCalledWith('unknownperson', expect.any(Function));
        expect(input).toHaveValue('unknownperson');
        expect(screen.getByTestId('inviteButton')).toBeDisabled();
        await waitFor(() => {
            expect(document.querySelector('.users-emails-input__menu-notice')).toHaveTextContent('No one found matching unknownperson. Enter their email to invite them.');
        });
    });

    it('creates a chip for a pasted single valid email and enables invite', async () => {
        const user = userEvent.setup();
        const {onChangeUsersEmails} = renderControlledInviteView();

        const input = screen.getByRole('combobox', {name: 'Invite People'});
        await user.click(input);
        await user.paste('person.one@example.com');

        await waitFor(() => {
            expect(onChangeUsersEmails).toHaveBeenCalledWith(['person.one@example.com']);
        });

        expect(input).toHaveValue('');
        expect(screen.getByTestId('inviteButton')).toBeEnabled();
    });

    it('creates chips for pasted space-separated valid emails and enables invite', async () => {
        const user = userEvent.setup();
        const {onChangeUsersEmails} = renderControlledInviteView();

        const input = screen.getByRole('combobox', {name: 'Invite People'});
        await user.click(input);
        fireEvent.paste(input, {
            clipboardData: {
                getData: (type: string) => {
                    if (type === 'Text') {
                        return 'person.one@example.com person.two@example.com';
                    }
                    return '';
                },
            },
        });

        await waitFor(() => {
            expect(onChangeUsersEmails).toHaveBeenCalledWith(['person.one@example.com', 'person.two@example.com']);
        });

        expect(input).toHaveValue('');
        expect(screen.getByTestId('inviteButton')).toBeEnabled();
    });

    it('does not create a chip prematurely while typing a valid email', async () => {
        const user = userEvent.setup();
        const {onChangeUsersEmails, onUsersInputChange} = renderControlledInviteView();

        const input = screen.getByRole('combobox', {name: 'Invite People'});
        await user.click(input);
        await user.type(input, 'one@example.com');

        expect(onChangeUsersEmails).not.toHaveBeenCalledWith(['one@example.com']);
        expect(onUsersInputChange).toHaveBeenCalledWith('one@example.com');
        expect(input).toHaveValue('one@example.com');
        expect(screen.getByTestId('inviteButton')).toBeDisabled();
    });

    describe('pre-set member profiles', () => {
        it('hides the profile inputs when the lock setting is none', () => {
            renderWithContext(
                <InviteView
                    {...defaultProps}
                    usersEmails={['one@example.com']}
                />,
                state,
            );
            expect(screen.queryByTestId('MemberProfileInputs')).not.toBeInTheDocument();
        });

        it('shows the profile inputs when the lock setting is enabled', () => {
            renderWithContext(
                <InviteView
                    {...defaultProps}
                    lockProfileFieldsForEmailUsers='name_and_username'
                    usersEmails={['one@example.com']}
                />,
                state,
            );
            expect(screen.getByTestId('MemberProfileInputs')).toBeInTheDocument();
        });

        it('hides the profile inputs when inviting guests', () => {
            renderWithContext(
                <InviteView
                    {...defaultProps}
                    lockProfileFieldsForEmailUsers='name_and_username'
                    inviteType={InviteType.GUEST}
                    usersEmails={['one@example.com']}
                />,
                state,
            );
            expect(screen.queryByTestId('MemberProfileInputs')).not.toBeInTheDocument();
        });

        it('hides the profile inputs when email invitations are disabled', () => {
            renderWithContext(
                <InviteView
                    {...defaultProps}
                    lockProfileFieldsForEmailUsers='name_and_username'
                    emailInvitationsEnabled={false}
                    usersEmails={['one@example.com']}
                />,
                state,
            );
            expect(screen.queryByTestId('MemberProfileInputs')).not.toBeInTheDocument();
        });

        it('disables invite when a pre-set profile has an invalid username', () => {
            renderWithContext(
                <InviteView
                    {...defaultProps}
                    lockProfileFieldsForEmailUsers='name_and_username'
                    usersEmails={['one@example.com']}
                    profiles={{
                        'one@example.com': {
                            email: 'one@example.com',
                            username: 'inv@lid',
                            first_name: 'One',
                            last_name: 'Example',
                        },
                    }}
                />,
                state,
            );
            expect(screen.getByTestId('inviteButton')).toBeDisabled();
        });

        it('keeps invite enabled when pre-set profiles are empty or valid', () => {
            renderWithContext(
                <InviteView
                    {...defaultProps}
                    lockProfileFieldsForEmailUsers='name_and_username'
                    usersEmails={['one@example.com', 'two@example.com']}
                    profiles={{
                        'one@example.com': {
                            email: 'one@example.com',
                            username: 'one.example',
                            first_name: 'One',
                            last_name: 'Example',
                        },
                    }}
                />,
                state,
            );
            expect(screen.getByTestId('inviteButton')).toBeEnabled();
        });
    });

    it('shows the strict membership-policy notice, attribute tags, and invite-link warning on a private governed team', () => {
        props = {
            ...defaultProps,
            membershipPolicyEnforced: true,
            membershipPolicyStrict: true,
            currentTeam: {id: 'team1', display_name: 'Team One', invite_id: 'abc'} as Team,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        expect(screen.getByText('Only users who meet the membership requirements can be added to this team.')).toBeInTheDocument();
        expect(screen.getByText('Department: Engineering')).toBeInTheDocument();
        expect(screen.getByText('People who use this link must meet the membership requirements to join.')).toBeInTheDocument();

        // The notice and the link warning are exposed as live status regions.
        expect(screen.getAllByRole('status').length).toBeGreaterThanOrEqual(2);
    });

    it('softens the notice and link warning to advisory copy on a public governed team', () => {
        props = {
            ...defaultProps,
            membershipPolicyEnforced: true,
            membershipPolicyStrict: false,
            currentTeam: {id: 'team1', display_name: 'Team One', invite_id: 'abc'} as Team,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        // Advisory copy is shown, and the strict phrasing is gone.
        expect(screen.getByText('This team has membership requirements')).toBeInTheDocument();
        expect(screen.getByText('Users who do not meet them can still join, but will not be automatically added.')).toBeInTheDocument();
        expect(screen.getByText('People who use this link can join even if they do not meet the membership requirements, but will not be automatically added.')).toBeInTheDocument();
        expect(screen.getByText('Department: Engineering')).toBeInTheDocument();
        expect(screen.queryByText('Only users who meet the membership requirements can be added to this team.')).not.toBeInTheDocument();
        expect(screen.queryByText('People who use this link must meet the membership requirements to join.')).not.toBeInTheDocument();
    });

    it('does not show the membership-policy notice on a non-governed team', () => {
        props = {
            ...defaultProps,
            membershipPolicyEnforced: false,
            currentTeam: {id: 'team1', display_name: 'Team One', invite_id: 'abc'} as Team,
        };

        renderWithContext(
            <InviteView {...props}/>,
            state,
        );

        expect(screen.queryByText('Only users who meet the membership requirements can be added to this team.')).not.toBeInTheDocument();
        expect(screen.queryByText('People who use this link must meet the membership requirements to join.')).not.toBeInTheDocument();
    });

    it('shows Show QR code button for open teams when caller has invite_user permission and uses canonical SiteURL', async () => {
        props = {
            ...defaultProps,
            inviteType: InviteType.MEMBER,
            currentTeam: {id: 'team1', display_name: 'Team One', invite_id: 'inv123', type: 'O', group_constrained: false} as Team,
        };

        const stateWithInvitePermission = {
            ...state,
            entities: {
                ...state.entities,
                general: {
                    ...state.entities.general,
                    config: {
                        ...state.entities.general.config,
                        SiteURL: 'https://chat.example.com/mm/',
                    },
                },
                roles: {
                    roles: {
                        system_user: {
                            permissions: ['invite_user'],
                        },
                    },
                },
            },
        };

        const {store} = renderWithContext(
            <InviteView {...props}/>,
            stateWithInvitePermission,
        );

        const qrButton = screen.getByTestId('InviteView__showQRCode');
        expect(qrButton).toBeInTheDocument();

        await userEvent.click(qrButton);

        const modalEntry = store.getState().views.modals.modalState.server_qr;
        expect(modalEntry).toBeDefined();
        expect(modalEntry.open).toBe(true);
        expect(modalEntry.dialogProps).toMatchObject({
            teamId: 'team1',
            teamDisplayName: 'Team One',
            inviteUrl: 'https://chat.example.com/mm/signup_user_complete/?id=inv123',
            initialScope: 'team',
            isStacked: true,
        });
    });

    it('hides Show QR code button when lacking invite_user permission, missing invite_id, group-constrained, invite-only, guest invite, or missing SiteURL', () => {
        const stateWithInvitePermission = {
            ...state,
            entities: {
                ...state.entities,
                general: {
                    ...state.entities.general,
                    config: {
                        ...state.entities.general.config,
                        SiteURL: 'https://chat.example.com',
                    },
                },
                roles: {
                    roles: {
                        system_user: {
                            permissions: ['invite_user'],
                        },
                    },
                },
            },
        };

        // Missing invite_user permission
        const openTeamProps: Props = {
            ...defaultProps,
            inviteType: InviteType.MEMBER,
            currentTeam: {id: 'team1', display_name: 'Team One', invite_id: 'inv123', type: 'O', group_constrained: false} as Team,
        };
        const stateWithoutPermission = {
            ...state,
            entities: {
                ...state.entities,
                general: {
                    ...state.entities.general,
                    config: {
                        ...state.entities.general.config,
                        SiteURL: 'https://chat.example.com',
                    },
                },
            },
        };
        const {unmount: unmountNoPerm} = renderWithContext(<InviteView {...openTeamProps}/>, stateWithoutPermission);
        expect(screen.queryByTestId('InviteView__showQRCode')).not.toBeInTheDocument();
        unmountNoPerm();

        // Missing invite_id
        const {unmount: unmountNoInviteId} = renderWithContext(
            <InviteView
                {...openTeamProps}
                currentTeam={{...openTeamProps.currentTeam, invite_id: ''}}
            />,
            stateWithInvitePermission,
        );
        expect(screen.queryByTestId('InviteView__showQRCode')).not.toBeInTheDocument();
        unmountNoInviteId();

        // Group-constrained team
        const {unmount: unmountConstrained} = renderWithContext(
            <InviteView
                {...openTeamProps}
                currentTeam={{...openTeamProps.currentTeam, group_constrained: true}}
            />,
            stateWithInvitePermission,
        );
        expect(screen.queryByTestId('InviteView__showQRCode')).not.toBeInTheDocument();
        unmountConstrained();

        // Invite-only team (type: 'I')
        const {unmount: unmountInviteOnly} = renderWithContext(
            <InviteView
                {...openTeamProps}
                currentTeam={{...openTeamProps.currentTeam, type: 'I'}}
            />,
            stateWithInvitePermission,
        );
        expect(screen.queryByTestId('InviteView__showQRCode')).not.toBeInTheDocument();
        unmountInviteOnly();

        // Guest invite
        const {unmount: unmountGuest} = renderWithContext(
            <InviteView
                {...openTeamProps}
                inviteType={InviteType.GUEST}
            />,
            stateWithInvitePermission,
        );
        expect(screen.queryByTestId('InviteView__showQRCode')).not.toBeInTheDocument();
        unmountGuest();

        // Missing SiteURL
        renderWithContext(<InviteView {...openTeamProps}/>, state);
        expect(screen.queryByTestId('InviteView__showQRCode')).not.toBeInTheDocument();
    });
});
