// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useEffect, useState} from 'react';
import {useSelector} from 'react-redux';

import {getSocketStatus} from 'selectors/views/websocket';

export type ServerConnectionStatus = {
    isOffline: boolean;
    browserOffline: boolean;
    websocketDisconnected: boolean;
};

function getBrowserOnline(): boolean {
    if (typeof navigator === 'undefined') {
        return true;
    }
    return navigator.onLine !== false;
}

/**
 * Tracks whether the client has lost its connection to the Bettermost server.
 * Combines Redux WebSocket status (ignoring initial load where lastDisconnectAt === 0)
 * with browser navigator.onLine / online / offline events.
 */
export function useServerConnectionStatus(): ServerConnectionStatus {
    const socketStatus = useSelector(getSocketStatus);
    const [browserOnline, setBrowserOnline] = useState<boolean>(getBrowserOnline);

    useEffect(() => {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const handleOnline = () => setBrowserOnline(true);
        const handleOffline = () => setBrowserOnline(false);

        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);
        setBrowserOnline(getBrowserOnline());

        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
        };
    }, []);

    const browserOffline = !browserOnline;
    const websocketDisconnected = Boolean(socketStatus && !socketStatus.connected && socketStatus.lastDisconnectAt > 0);
    const isOffline = browserOffline || websocketDisconnected;

    return {
        isOffline,
        browserOffline,
        websocketDisconnected,
    };
}
