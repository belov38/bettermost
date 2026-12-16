// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {
    archiveHarnessThread,
    createHarnessThread,
    fetchHarnessProviders,
    fetchHarnessThreads,
    unarchiveHarnessThread,
} from '@agents/actions/remote/harness';
import {goToAgentEnvironment} from '@agents/screens/navigation';
import harnessStore from '@agents/store/harness_store';
import DatabaseManager from '@database/manager';
import {bottomSheet, dismissBottomSheet, navigateBack} from '@screens/navigation';
import {renderWithEverything} from '@test/intl-test-helper';

import HarnessThreadsListView from './harness_threads_list';

import type {AgentProviderInstance, AgentThread} from '@agents/types';

jest.mock('react-native-gesture-handler/ReanimatedSwipeable', () => {
    return function MockSwipeable({children, renderRightActions}: {children: React.ReactNode; renderRightActions: () => React.ReactNode}) {
        return (
            <>
                {children}
                {renderRightActions()}
            </>
        );
    };
});

jest.mock('@gorhom/bottom-sheet', () => ({
    BottomSheetScrollView: require('react-native').ScrollView,
}));

jest.mock('expo-router', () => ({
    useNavigation: () => ({setOptions: jest.fn()}),
    useLocalSearchParams: () => ({}),
    useFocusEffect: (effect: () => () => void) => require('react').useEffect(effect, [effect]),
}));

jest.mock('@context/server', () => ({
    useServerUrl: () => 'https://chat.bettermost.org',
}));

jest.mock('@actions/remote/thread', () => ({
    fetchAndSwitchToThread: jest.fn().mockResolvedValue({}),
}));

jest.mock('@agents/actions/remote/harness', () => ({
    archiveHarnessThread: jest.fn().mockResolvedValue({}),
    unarchiveHarnessThread: jest.fn().mockResolvedValue({}),
    createHarnessThread: jest.fn(),
    fetchHarnessProviders: jest.fn().mockResolvedValue({data: []}),
    fetchHarnessThreads: jest.fn().mockResolvedValue({data: []}),
}));

jest.mock('@agents/screens/navigation', () => ({
    consumePendingOpenAgentComposer: jest.fn(() => false),
    goToAgentEnvironment: jest.fn(),
}));

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
    bottomSheet: jest.fn(),
    dismissBottomSheet: jest.fn(),
}));

const SERVER_URL = 'https://chat.bettermost.org';

const BASE_CAPABILITIES = {
    supports_steer: true,
    supports_interrupt: true,
    supports_plan_mode: true,
    supports_approvals: true,
    supports_user_input: true,
    supports_reasoning: true,
    supports_resume: true,
    supports_attachments: true,
};

function makeProvider(overrides: Partial<AgentProviderInstance> = {}): AgentProviderInstance {
    return {
        id: 'prov-codex',
        environment_id: 'env-1',
        driver_kind: 'codex',
        instance_key: 'codex',
        display_name: 'Codex',
        enabled: true,
        status: 'ready',
        auth_status: 'authenticated',
        capabilities: BASE_CAPABILITIES,
        models: [{id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol'}],
        update_at: 1000,
        ...overrides,
    };
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
    return {
        id: 'th-1',
        environment_id: 'env-1',
        owner_user_id: 'user-1',
        channel_id: 'dm-1',
        root_post_id: 'root-1',
        bot_user_id: 'bot-1',
        driver_kind: 'codex',
        model: 'gpt-6.2-sol',
        runtime_mode: 'auto',
        interaction_mode: 'default',
        cwd: '/workspace',
        title: 'Sales Dashboard Example',
        title_source: 'auto',
        archived_at: 0,
        create_at: 1000,
        update_at: 2000,
        delete_at: 0,
        ...overrides,
    };
}

describe('HarnessThreadsListView', () => {
    beforeEach(async () => {
        await DatabaseManager.init([SERVER_URL]);
        jest.clearAllMocks();
        jest.mocked(createHarnessThread).mockReset();
        harnessStore.removeServer(SERVER_URL);
    });

    afterEach(async () => {
        await act(async () => {
            await DatabaseManager.destroyServerDatabase(SERVER_URL);
        });
    });

    function renderScreen(initialOpenComposer = false, locale = 'en') {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(SERVER_URL);
        return renderWithEverything(
            <HarnessThreadsListView initialOpenComposer={initialOpenComposer}/>,
            {database, locale},
        );
    }

    test('shows the inbox and opens a separate composer with no picker for one provider', async () => {
        harnessStore.setProviders(SERVER_URL, [makeProvider()]);
        harnessStore.setThreads(SERVER_URL, [makeThread()]);
        jest.mocked(createHarnessThread).mockResolvedValue({
            data: makeThread({id: 'th-new', root_post_id: 'root-new'}),
        });

        const {getByTestId, queryByTestId, getByText} = renderScreen();
        expect(getByText('Sales Dashboard Example')).toBeOnTheScreen();
        expect(queryByTestId('agent_threads_list.prompt_input')).toBeNull();
        expect(fetchHarnessProviders).not.toHaveBeenCalled();
        fireEvent.press(getByTestId('agent_threads_list.new_chat_button'));
        expect(queryByTestId('agent_threads_list.flat_list')).toBeNull();
        expect(queryByTestId('agent_threads_list.provider_picker')).toBeNull();
        expect(getByText('Codex')).toBeOnTheScreen();
        const send = getByTestId('agent_threads_list.start_chat_button');
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), '  ');
        expect(send).toBeDisabled();
        expect(createHarnessThread).not.toHaveBeenCalled();
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), '  Build a KPI chart  ');
        await act(async () => {
            fireEvent.press(send);
        });
        expect(fetchAndSwitchToThread).toHaveBeenCalledWith(SERVER_URL, 'root-new', false, undefined, expect.any(AbortSignal));
        expect(createHarnessThread).toHaveBeenCalledWith(SERVER_URL, {
            driver_kind: 'codex',
            provider_instance_id: 'prov-codex',
            initial_prompt: 'Build a KPI chart',
        });
        expect(queryByTestId('agent_threads_list.new_chat_composer')).toBeNull();
    });

    test('uses Russian labels throughout the inbox and first message', async () => {
        harnessStore.setProviders(SERVER_URL, [makeProvider()]);
        harnessStore.setThreads(SERVER_URL, [makeThread()]);
        const {getByText, getByLabelText, getByPlaceholderText} = renderScreen(false, 'ru');
        expect(getByText('Агенты')).toBeOnTheScreen();
        expect(getByText('Активные')).toBeOnTheScreen();
        expect(getByText('Архив')).toBeOnTheScreen();
        await act(async () => {
            fireEvent.press(getByLabelText('Новый чат'));
        });
        expect(getByText('Чем могу помочь?')).toBeOnTheScreen();
        expect(getByPlaceholderText('Опишите задачу…')).toBeOnTheScreen();
        expect(getByLabelText('Отправить')).toBeDisabled();
    });

    test('chooses an eligible provider in the sheet, remembers it and keeps the prompt on failure', async () => {
        harnessStore.setProviders(SERVER_URL, [
            makeProvider(),
            makeProvider({id: 'work', display_name: 'Work Claude', driver_kind: 'claude'}),
            makeProvider({id: 'disabled', driver_kind: 'opencode', enabled: false}),
        ]);
        jest.mocked(createHarnessThread).mockResolvedValueOnce({error: 'Offline'});
        const {getByTestId, queryByTestId, findByText, rerender} = renderScreen(true);
        fireEvent.press(getByTestId('agent_threads_list.provider_picker'));
        const [renderSheet] = jest.mocked(bottomSheet).mock.calls[0];
        rerender(
            <>
                <HarnessThreadsListView initialOpenComposer={true}/>
                {renderSheet()}
            </>,
        );
        expect(queryByTestId('agent_threads_list.driver.opencode')).toBeNull();
        fireEvent.press(getByTestId('agent_threads_list.driver.claude'));
        expect(dismissBottomSheet).toHaveBeenCalled();
        rerender(<HarnessThreadsListView initialOpenComposer={true}/>);
        expect(await findByText('Work Claude')).toBeOnTheScreen();
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Hello');
        fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        expect(await findByText('Offline')).toBeOnTheScreen();
        expect(getByTestId('agent_threads_list.prompt_input')).toHaveDisplayValue('Hello');
        expect(createHarnessThread).toHaveBeenCalledWith(SERVER_URL, {
            driver_kind: 'claude', provider_instance_id: 'work', initial_prompt: 'Hello',
        });
        expect(fetchAndSwitchToThread).not.toHaveBeenCalled();
        jest.mocked(createHarnessThread).mockResolvedValueOnce({data: makeThread()});
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        });
        expect(fetchAndSwitchToThread).toHaveBeenCalledTimes(1);
        expect(createHarnessThread).toHaveBeenCalledTimes(2);
        fireEvent.press(getByTestId('agent_threads_list.new_chat_button'));
        expect(await findByText('Work Claude')).toBeOnTheScreen();
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.back_button'));
        });
        expect(navigateBack).not.toHaveBeenCalled();
        expect(getByTestId('agent_threads_list.flat_list')).toBeOnTheScreen();
    });

    test('keeps the draft with its original instance when a saved preference arrives late', async () => {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(SERVER_URL);
        let finish!: (id: string) => void;
        const preference = new Promise<string>((resolve) => {
            finish = resolve;
        });
        const read = jest.spyOn(database.localStorage, 'get').mockReturnValueOnce(preference);
        harnessStore.setProviders(SERVER_URL, [makeProvider(), makeProvider({id: 'work', display_name: 'Work Codex'})]);
        const {getByTestId, getByText} = renderScreen(true);
        expect(read).toHaveBeenCalledWith('agents.last_provider_id');
        read.mockRestore();
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Private draft');
        await act(async () => finish('work'));
        expect(getByText('Codex')).toBeOnTheScreen();
        jest.mocked(createHarnessThread).mockResolvedValueOnce({data: makeThread()});
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        });
        expect(createHarnessThread).toHaveBeenCalledWith(SERVER_URL, expect.objectContaining({provider_instance_id: 'prov-codex'}));
    });

    test('requires a new choice if the draft provider disappears, even with one same-driver alternative', async () => {
        harnessStore.setProviders(SERVER_URL, [makeProvider()]);
        const {getByTestId, getByLabelText, rerender} = renderScreen(true);
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Keep me');
        await act(async () => {
            harnessStore.setProviders(SERVER_URL, [makeProvider({id: 'work', display_name: 'Work Codex'})]);
        });
        expect(getByTestId('agent_threads_list.prompt_input')).toHaveDisplayValue('Keep me');
        const send = getByTestId('agent_threads_list.start_chat_button');
        expect(send).toBeDisabled();
        fireEvent.press(send);
        expect(createHarnessThread).not.toHaveBeenCalled();
        fireEvent.press(getByLabelText('Select an agent'));
        const [renderSheet] = jest.mocked(bottomSheet).mock.calls[0];
        rerender(
            <>
                <HarnessThreadsListView initialOpenComposer={true}/>
                {renderSheet()}
            </>,
        );
        fireEvent.press(getByLabelText('Work Codex'));
        rerender(<HarnessThreadsListView initialOpenComposer={true}/>);
        jest.mocked(createHarnessThread).mockResolvedValueOnce({data: makeThread()});
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        });
        expect(createHarnessThread).toHaveBeenCalledWith(SERVER_URL, {
            driver_kind: 'codex', provider_instance_id: 'work', initial_prompt: 'Keep me',
        });
    });

    test('returns to the saved chat after creation succeeds but navigation fails', async () => {
        harnessStore.setProviders(SERVER_URL, [makeProvider()]);
        jest.mocked(createHarnessThread).mockImplementationOnce(async () => {
            const data = makeThread();
            harnessStore.upsertThread(SERVER_URL, data);
            return {data};
        });
        jest.mocked(fetchAndSwitchToThread).mockResolvedValueOnce({error: 'Channel save failed'});
        const {getByTestId, getByText, findByText} = renderScreen(true);
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Build a chart');
        fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        expect(await findByText('Channel save failed')).toBeOnTheScreen();
        await act(async () => {
            fireEvent.press(getByText('Sales Dashboard Example'));
        });
        expect(createHarnessThread).toHaveBeenCalledTimes(1);
        expect(fetchAndSwitchToThread).toHaveBeenCalledTimes(2);
    });

    test('back cancels opening a saved chat without closing a later composer', async () => {
        harnessStore.setProviders(SERVER_URL, [makeProvider()]);
        jest.mocked(createHarnessThread).mockResolvedValueOnce({data: makeThread()});
        let finish!: (result: {error: string}) => void;
        jest.mocked(fetchAndSwitchToThread).mockImplementationOnce(() => new Promise((resolve) => {
            finish = resolve;
        }));
        const {getByTestId, queryByText} = renderScreen();
        fireEvent.press(getByTestId('agent_threads_list.new_chat_button'));
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'First');
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        });
        const signal = jest.mocked(fetchAndSwitchToThread).mock.calls[0][4];
        expect(signal?.aborted).toBe(false);
        fireEvent.press(getByTestId('agent_threads_list.back_button'));
        expect(signal?.aborted).toBe(true);
        fireEvent.press(getByTestId('agent_threads_list.new_chat_button'));
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Second');
        await act(async () => finish({error: 'Stale error'}));
        expect(getByTestId('agent_threads_list.prompt_input')).toHaveDisplayValue('Second');
        fireEvent.press(getByTestId('agent_threads_list.back_button'));
        expect(queryByText('Stale error')).toBeNull();
    });

    test('leaving the inbox cancels a pending open of an existing chat', async () => {
        harnessStore.setThreads(SERVER_URL, [makeThread()]);
        let finish!: () => void;
        jest.mocked(fetchAndSwitchToThread).mockImplementationOnce(() => new Promise((resolve) => {
            finish = () => resolve({});
        }));
        const {getByText, unmount} = renderScreen();
        fireEvent.press(getByText('Sales Dashboard Example'));
        const signal = jest.mocked(fetchAndSwitchToThread).mock.calls[0][4];
        unmount();
        expect(signal?.aborted).toBe(true);
        await act(async () => finish());
    });

    test('opens only once during a slow fetch and allows retry after an opening error', async () => {
        harnessStore.setThreads(SERVER_URL, [makeThread()]);
        let finish!: (result: {error: string}) => void;
        jest.mocked(fetchAndSwitchToThread).mockImplementationOnce(() => new Promise((resolve) => {
            finish = resolve;
        }));
        const {getByText} = renderScreen();
        fireEvent.press(getByText('Sales Dashboard Example'));
        fireEvent.press(getByText('Sales Dashboard Example'));
        expect(fetchAndSwitchToThread).toHaveBeenCalledTimes(1);
        await act(async () => finish({error: 'Channel not found'}));
        expect(getByText('Channel not found')).toBeOnTheScreen();
        await act(async () => {
            fireEvent.press(getByText('Sales Dashboard Example'));
        });
        expect(fetchAndSwitchToThread).toHaveBeenCalledTimes(2);
    });

    test('opens existing chats and supports archive and restore on the matching tabs', async () => {
        harnessStore.setThreads(SERVER_URL, [makeThread(), makeThread({id: 'old', title: 'Older', archived_at: 2000})]);
        const {getByTestId, queryByText, getByText} = renderScreen();
        expect(queryByText('Older')).toBeNull();
        await act(async () => {
            fireEvent.press(getByText('Sales Dashboard Example'));
        });
        expect(fetchAndSwitchToThread).toHaveBeenCalledWith(SERVER_URL, 'root-1', false, undefined, expect.any(AbortSignal));
        fireEvent.press(getByTestId('agent_threads_list.archive.th-1'));
        expect(archiveHarnessThread).toHaveBeenCalledWith(SERVER_URL, 'th-1');
        fireEvent.press(getByTestId('agent_threads_list.filter.archived'));
        expect(queryByText('Sales Dashboard Example')).toBeNull();
        expect(fetchHarnessThreads).toHaveBeenCalledWith(SERVER_URL, true);
        fireEvent.press(getByTestId('agent_threads_list.archive.old'));
        expect(unarchiveHarnessThread).toHaveBeenCalledWith(SERVER_URL, 'old');
        fireEvent.press(getByTestId('agent_threads_list.new_chat_button'));
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.back_button'));
        });
        expect(getByText('Older')).toBeOnTheScreen();
        expect(navigateBack).not.toHaveBeenCalled();
    });

    test('leaving a direct composer prevents a late send from starting navigation during the pop transition', async () => {
        harnessStore.setProviders(SERVER_URL, [makeProvider()]);
        let finish!: (result: {data: AgentThread}) => void;
        jest.mocked(createHarnessThread).mockImplementationOnce(() => new Promise((resolve) => {
            finish = resolve;
        }));
        const {getByTestId} = renderScreen(true);
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Hello');
        fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        fireEvent.press(getByTestId('agent_threads_list.back_button'));
        expect(navigateBack).toHaveBeenCalled();
        await act(async () => finish({data: makeThread()}));
        expect(fetchAndSwitchToThread).not.toHaveBeenCalled();
    });

    test('does not submit twice or reopen a chat after going back during a pending send', async () => {
        harnessStore.setProviders(SERVER_URL, [makeProvider()]);
        let finish!: (result: {data: AgentThread}) => void;
        jest.mocked(createHarnessThread).mockImplementationOnce(() => new Promise((resolve) => {
            finish = resolve;
        }));
        const {getByTestId} = renderScreen();
        fireEvent.press(getByTestId('agent_threads_list.new_chat_button'));
        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Hello');
        const send = getByTestId('agent_threads_list.start_chat_button');
        fireEvent.press(send);
        fireEvent.press(send);
        expect(createHarnessThread).toHaveBeenCalledTimes(1);
        fireEvent.press(getByTestId('agent_threads_list.back_button'));
        await act(async () => finish({data: makeThread()}));
        expect(fetchAndSwitchToThread).not.toHaveBeenCalled();
    });

    test('selects custom-endpoint Codex (auth_status=unknown, auth_required=false) and hides unauthenticated harnesses', async () => {
        harnessStore.setProviders(SERVER_URL, [
            makeProvider({
                id: 'prov-antigravity',
                driver_kind: 'antigravity',
                instance_key: 'antigravity',
                display_name: 'Antigravity',
                auth_status: 'unauthenticated',
                models: [],
            }),
            makeProvider({
                id: 'prov-claude',
                driver_kind: 'claude',
                instance_key: 'claude',
                display_name: 'Claude',
                auth_status: 'unauthenticated',
                models: [],
            }),
            makeProvider({
                id: 'prov-codex',
                driver_kind: 'codex',
                instance_key: 'codex',
                display_name: 'Codex',
                auth_status: 'unknown',
                capabilities: {
                    ...BASE_CAPABILITIES,
                    auth_required: false,
                },
                models: [{id: 'custom-gpt', display_name: 'Custom GPT'}],
            }),
            makeProvider({
                id: 'prov-opencode',
                driver_kind: 'opencode',
                instance_key: 'opencode',
                display_name: 'OpenCode',
                auth_status: 'unauthenticated',
                models: [],
            }),
        ]);
        (createHarnessThread as jest.Mock).mockResolvedValue({
            data: makeThread({id: 'th-custom', title: 'Custom Codex Chat', root_post_id: 'root-custom'}),
        });

        const {getByTestId, queryByTestId} = renderScreen(true);

        await waitFor(() => {
            expect(fetchHarnessProviders).toHaveBeenCalledWith(SERVER_URL);
        });

        expect(queryByTestId('agent_threads_list.provider_picker')).toBeNull();
        expect(queryByTestId('agent_threads_list.driver.antigravity')).toBeNull();
        expect(queryByTestId('agent_threads_list.driver.claude')).toBeNull();
        expect(queryByTestId('agent_threads_list.driver.opencode')).toBeNull();

        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Run custom endpoint');
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));
        });

        expect(createHarnessThread).toHaveBeenCalledWith(SERVER_URL, {
            driver_kind: 'codex',
            provider_instance_id: 'prov-codex',
            initial_prompt: 'Run custom endpoint',
        });
    });

    test('shows Connect a provider CTA linking to Agent Settings instead of unauthenticated harnesses when none are eligible', async () => {
        harnessStore.setProviders(SERVER_URL, [
            makeProvider({
                id: 'prov-antigravity',
                driver_kind: 'antigravity',
                instance_key: 'antigravity',
                display_name: 'Antigravity',
                auth_status: 'unauthenticated',
            }),
            makeProvider({
                id: 'prov-claude',
                driver_kind: 'claude',
                instance_key: 'claude',
                display_name: 'Claude',
                enabled: false,
                auth_status: 'authenticated',
            }),
            makeProvider({
                id: 'prov-opencode',
                driver_kind: 'opencode',
                instance_key: 'opencode',
                display_name: 'OpenCode',
                auth_status: 'authenticated',
                models: [],
            }),
        ]);

        const {getByTestId, queryByTestId} = renderScreen(true);

        await waitFor(() => {
            expect(getByTestId('agent_threads_list.connect_provider_cta')).toBeTruthy();
        });

        expect(queryByTestId('agent_threads_list.driver.antigravity')).toBeNull();
        expect(queryByTestId('agent_threads_list.driver.claude')).toBeNull();
        expect(queryByTestId('agent_threads_list.driver.opencode')).toBeNull();
        expect(queryByTestId('agent_threads_list.start_chat_button')).toBeNull();

        fireEvent.press(getByTestId('agent_threads_list.connect_provider_button'));
        expect(goToAgentEnvironment).toHaveBeenCalledWith({tab: 'providers'});
        fireEvent.press(getByTestId('agent_threads_list.back_button'));
        expect(navigateBack).toHaveBeenCalledTimes(1);
    });

    test('shows retry CTA when initial provider fetch fails with no cached providers and shows loading while retrying', async () => {
        let resolveRetry!: (value: {data: []}) => void;
        (fetchHarnessProviders as jest.Mock).
            mockResolvedValueOnce({error: 'Network error'}).
            mockImplementationOnce(() => new Promise((resolve) => {
                resolveRetry = resolve;
            }));

        const {getByTestId, getByText, queryByTestId} = renderScreen(true);

        await waitFor(() => {
            expect(getByTestId('agent_threads_list.retry_providers_button')).toBeTruthy();
        });
        expect(getByText('Network error')).toBeTruthy();

        fireEvent.press(getByTestId('agent_threads_list.retry_providers_button'));
        expect(getByTestId('agent_threads_list.providers_loading')).toBeTruthy();
        expect(queryByTestId('agent_threads_list.retry_providers_button')).toBeNull();

        resolveRetry({data: []});
        await waitFor(() => {
            expect(fetchHarnessProviders).toHaveBeenCalledTimes(2);
            expect(getByTestId('agent_threads_list.connect_provider_button')).toBeTruthy();
        });
    });
});
