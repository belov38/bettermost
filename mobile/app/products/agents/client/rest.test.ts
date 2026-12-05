// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import clientAgents from './rest';

describe('ClientAgents', () => {
    const mockDoFetch = jest.fn();

    const BaseClass = class {
        urlVersion = '/api/v4';
        doFetch = mockDoFetch;
    };
    const Client = clientAgents(BaseClass);
    const client = new Client();

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('getAgentsRoute', () => {
        it('should return the correct route', () => {
            expect(client.getAgentsRoute()).toBe('/plugins/mattermost-ai');
        });
    });

    describe('getAIBots', () => {
        it('should make correct API call', async () => {
            await client.getAIBots();
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/ai_bots',
                {method: 'get'},
            );
        });
    });

    describe('getAIThreads', () => {
        it('should make correct API call', async () => {
            await client.getAIThreads();
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/ai_threads',
                {method: 'get'},
            );
        });
    });

    describe('stopGeneration', () => {
        it('should make correct API call', async () => {
            await client.stopGeneration('post-123');
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/post/post-123/stop',
                {method: 'post'},
            );
        });
    });

    describe('regenerateResponse', () => {
        it('should make correct API call', async () => {
            await client.regenerateResponse('post-456');
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/post/post-456/regenerate',
                {method: 'post'},
            );
        });
    });

    describe('submitToolApproval', () => {
        it('should make correct API call with accepted tool IDs', async () => {
            const acceptedToolIds = ['tool-1', 'tool-2'];
            await client.submitToolApproval('post-789', acceptedToolIds);
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/post/post-789/tool_call',
                {
                    method: 'post',
                    body: {accepted_tool_ids: acceptedToolIds},
                },
            );
        });

        it('should include tool_answers in the body when answers are provided', async () => {
            const toolAnswers = {
                'tool-1': {selected: ['Option A'], custom: 'my own idea'},
                'tool-2': {selected: ['Option B']},
            };
            await client.submitToolApproval('post-789', ['tool-1', 'tool-2'], toolAnswers);
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/post/post-789/tool_call',
                {
                    method: 'post',
                    body: {
                        accepted_tool_ids: ['tool-1', 'tool-2'],
                        tool_answers: toolAnswers,
                    },
                },
            );
        });

        it('should omit the tool_answers key when no answers are provided', async () => {
            await client.submitToolApproval('post-789', ['tool-1']);
            const body = mockDoFetch.mock.calls[0][1].body;
            expect('tool_answers' in body).toBe(false);
        });

        it('should make correct API call with empty tool IDs', async () => {
            await client.submitToolApproval('post-789', []);
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/post/post-789/tool_call',
                {
                    method: 'post',
                    body: {accepted_tool_ids: []},
                },
            );
        });
    });

    describe('getConversation', () => {
        it('should make correct API call', async () => {
            await client.getConversation('conv-123');
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/conversations/conv-123',
                {method: 'get'},
            );
        });
    });

    describe('doLoopInAgent', () => {
        it('should make correct API call with the bot username in the query', async () => {
            await client.doLoopInAgent('post-123', 'ai-bot');
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/post/post-123/loop_in_agent?botUsername=ai-bot',
                {method: 'post'},
            );
        });

        it('should percent-encode a bot username that needs encoding', async () => {
            await client.doLoopInAgent('post-123', 'my bot');
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/plugins/mattermost-ai/post/post-123/loop_in_agent?botUsername=my%20bot',
                {method: 'post'},
            );
        });
    });

    describe('Native Agent Harness endpoints', () => {
        it('getHarnessRoute returns /api/v4/harness', () => {
            expect(client.getHarnessRoute()).toBe('/api/v4/harness');
        });

        it('getHarnessEnvironment calls GET /api/v4/harness/environment', async () => {
            await client.getHarnessEnvironment();
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment', {method: 'get'});
        });

        it('updateHarnessEnvironment calls PUT /api/v4/harness/environment', async () => {
            await client.updateHarnessEnvironment({name: 'My Sandbox', idle_suspend_minutes: 45});
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment', {
                method: 'put',
                body: {name: 'My Sandbox', idle_suspend_minutes: 45},
            });
        });

        it('deleteHarnessEnvironment calls DELETE /api/v4/harness/environment', async () => {
            await client.deleteHarnessEnvironment();
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment', {method: 'delete'});
        });

        it('wakeHarnessEnvironment calls POST /api/v4/harness/environment/wake', async () => {
            await client.wakeHarnessEnvironment();
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment/wake', {method: 'post'});
        });

        it('suspendHarnessEnvironment calls POST /api/v4/harness/environment/suspend', async () => {
            await client.suspendHarnessEnvironment(true);
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment/suspend', {
                method: 'post',
                body: {force: true},
            });
        });

        it('recreateHarnessEnvironment deletes then fetches environment', async () => {
            mockDoFetch.mockResolvedValueOnce(undefined).mockResolvedValueOnce({id: 'env-new'});
            const env = await client.recreateHarnessEnvironment();
            expect(mockDoFetch).toHaveBeenNthCalledWith(1, '/api/v4/harness/environment', {method: 'delete'});
            expect(mockDoFetch).toHaveBeenNthCalledWith(2, '/api/v4/harness/environment', {method: 'get'});
            expect(env).toEqual({id: 'env-new'});
        });

        it('syncHarnessEnvironmentSecrets calls PUT /api/v4/harness/environment/secrets', async () => {
            await client.syncHarnessEnvironmentSecrets({OPENAI_API_KEY: 'sk-1'}, ['OLD_KEY']);
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment/secrets', {
                method: 'put',
                body: {set: {OPENAI_API_KEY: 'sk-1'}, delete: ['OLD_KEY']},
            });
        });

        it('listHarnessProviders calls GET /api/v4/harness/environment/providers', async () => {
            await client.listHarnessProviders();
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment/providers', {method: 'get'});
        });

        it('probeHarnessProviders calls POST /api/v4/harness/environment/providers/probe', async () => {
            await client.probeHarnessProviders(['codex']);
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/environment/providers/probe', {
                method: 'post',
                body: {drivers: ['codex']},
            });
        });

        it('listHarnessThreads calls GET /api/v4/harness/threads with query params', async () => {
            await client.listHarnessThreads(true, 1, 25);
            expect(mockDoFetch).toHaveBeenCalledWith(
                '/api/v4/harness/threads?archived=true&page=1&per_page=25',
                {method: 'get'},
            );
        });

        it('createHarnessThread calls POST /api/v4/harness/threads', async () => {
            await client.createHarnessThread({title: 'Fix CI', driver_kind: 'claude'});
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads', {
                method: 'post',
                body: {title: 'Fix CI', driver_kind: 'claude'},
            });
        });

        it('getHarnessThread, updateHarnessThread, archive, unarchive, delete thread', async () => {
            await client.getHarnessThread('th1');
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1', {method: 'get'});

            await client.updateHarnessThread('th1', {model: 'gpt-5-codex'});
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1', {
                method: 'PATCH',
                body: {model: 'gpt-5-codex'},
            });

            await client.archiveHarnessThread('th1');
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1/archive', {method: 'post'});

            await client.unarchiveHarnessThread('th1');
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1/unarchive', {method: 'post'});

            await client.deleteHarnessThread('th1');
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1', {method: 'delete'});
        });

        it('startHarnessTurn, interruptHarnessThread, steerHarnessThread, getHarnessRun', async () => {
            await client.startHarnessTurn('th1', {prompt: 'Run tests'});
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1/turns', {
                method: 'post',
                body: {prompt: 'Run tests'},
            });

            await client.interruptHarnessThread('th1');
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1/interrupt', {method: 'post'});

            await client.steerHarnessThread('th1', 'Focus on mobile tests');
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/threads/th1/steer', {
                method: 'post',
                body: {message: 'Focus on mobile tests'},
            });

            await client.getHarnessRun('run1');
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/runs/run1', {method: 'get'});
        });

        it('respondHarnessRuntimeRequest calls POST /api/v4/harness/requests/{id}/respond', async () => {
            await client.respondHarnessRuntimeRequest('req1', 'approved', {decision: 'accept'});
            expect(mockDoFetch).toHaveBeenCalledWith('/api/v4/harness/requests/req1/respond', {
                method: 'post',
                body: {status: 'approved', response: {decision: 'accept'}},
            });
        });
    });
});
