// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"sync"
	"testing"

	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
	"github.com/mattermost/mattermost/server/v8/einterfaces/mocks"
)

func TestAgentHarnessClusterRouterWiring(t *testing.T) {
	t.Run("disabled_when_cluster_off", func(t *testing.T) {
		th := Setup(t)
		require.Nil(t, th.App.Channels().agentRunnerRouter)
	})

	t.Run("enabled_when_cluster_present", func(t *testing.T) {
		var mu sync.Mutex
		registered := make(map[model.ClusterEvent]einterfaces.ClusterMessageHandler)

		clusterMock := mocks.NewClusterInterface(t)
		clusterMock.On("GetClusterId").Return("node-wire-test").Maybe()
		clusterMock.On("IsLeader").Return(true).Maybe()
		clusterMock.On("GetClusterInfos").Return([]*model.ClusterInfo{{Id: "node-wire-test", IPAddress: "127.0.0.1"}}, nil).Maybe()
		clusterMock.On("StartInterNodeCommunication").Return().Maybe()
		clusterMock.On("StopInterNodeCommunication").Return().Maybe()
		clusterMock.On("Shutdown").Return().Maybe()
		clusterMock.On("SendClusterMessage", mock.Anything).Return().Maybe()
		clusterMock.On("SendClusterMessageToNode", mock.Anything, mock.Anything).Return(nil).Maybe()
		clusterMock.On("ConfigChanged", mock.Anything, mock.Anything, mock.Anything).Return(nil).Maybe()
		clusterMock.On("RegisterClusterMessageHandler", mock.Anything, mock.Anything).Run(func(args mock.Arguments) {
			ev, _ := args.Get(0).(model.ClusterEvent)
			h, _ := args.Get(1).(einterfaces.ClusterMessageHandler)
			mu.Lock()
			registered[ev] = h
			mu.Unlock()
		}).Return().Maybe()

		th := SetupWithClusterMock(t, clusterMock, JoinCluster)
		require.NotNil(t, th.App.Channels().agentRunnerRouter)

		mu.Lock()
		cmdHandler := registered[agents.ClusterEventAgentRunnerCommand]
		replyHandler := registered[agents.ClusterEventAgentRunnerReply]
		mu.Unlock()
		require.NotNil(t, cmdHandler, "ClusterEventAgentRunnerCommand must be registered on clustered startup")
		require.NotNil(t, replyHandler, "ClusterEventAgentRunnerReply must be registered on clustered startup")
	})
}
