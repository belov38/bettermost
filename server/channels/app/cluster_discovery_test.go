// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/mattermost/mattermost/server/public/model"
)

func setNodeID(id string) func(*model.Config) {
	return func(cfg *model.Config) { *cfg.ClusterSettings.NodeId = id }
}

func TestNodeIDStableAcrossConfigChange(t *testing.T) {
	mainHelper.Parallel(t)
	// Given a server started with NodeId "a"
	th := SetupConfig(t, setNodeID("a"))
	assert.Equal(t, "a", th.App.NodeID())

	// When the config NodeId changes at runtime
	th.App.UpdateConfig(setNodeID("b"))

	// Then the resolved NodeID is unchanged
	assert.Equal(t, "a", th.App.NodeID())
}

func TestGetClusterIdFallsBackToNodeID(t *testing.T) {
	mainHelper.Parallel(t)
	th := SetupConfig(t, setNodeID("p1"))

	assert.Equal(t, "p1", th.App.GetClusterId())
	assert.Equal(t, "", th.App.ClusterNodeID())
	assert.Equal(t, "health_check_p1", th.App.dbHealthCheckKey())
}

func TestAgentHarnessUsesPlatformNodeID(t *testing.T) {
	mainHelper.Parallel(t)
	th := SetupConfig(t, setNodeID("p1"))

	orch := th.App.Channels().newAgentHarnessOrchestrator()
	assert.Equal(t, "p1", orch.NodeID())
}
