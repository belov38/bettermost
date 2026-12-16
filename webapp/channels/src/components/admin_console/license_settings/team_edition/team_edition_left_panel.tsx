// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import './team_edition.scss';
export interface TeamEditionProps {
    openEELicenseModal: () => void;
}

const TeamEdition: React.FC<TeamEditionProps> = ({openEELicenseModal}: TeamEditionProps) => {
    const title = 'Bettermost';
    return (
        <div className='TeamEditionLeftPanel'>
            <div className='TeamEditionLeftPanel__Header'>
                <div className='TeamEditionLeftPanel__Title'>{title}</div>
            </div>
            <div
                className='TeamEditionLeftPanel__LicenseNotices'
                lang='en'
            >
                <p>{'Bettermost is open source software based on Mattermost. See LICENSE.txt in your root install directory for details.'}</p>
                <p>
                    {'When using an Enterprise license, see '}
                    <a
                        role='button'
                        onClick={openEELicenseModal}
                        className='openEELicenseModal'
                    >
                        {'here'}
                    </a>
                    {' for license details.'}
                </p>
                <p>{'See NOTICE.txt for information about open source software used in the system.'}</p>
            </div>
        </div>
    );
};

export default TeamEdition;
