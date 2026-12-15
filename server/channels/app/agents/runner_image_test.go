// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/mattermost/mattermost/server/public/model"
)

func TestDefaultRunnerImageFollowsServerRelease(t *testing.T) {
	orig := model.BuildNumber
	t.Cleanup(func() { model.BuildNumber = orig })

	for buildNumber, want := range map[string]string{
		"0.3.2":                     "ghcr.io/belov38/bettermost-runner:v0.3.2",
		"0.3.3-nightly.20261216.11": "ghcr.io/belov38/bettermost-runner:v0.3.3-nightly.20261216.11",
		"dev":                       "ghcr.io/belov38/bettermost-runner:latest",
		"":                          "ghcr.io/belov38/bettermost-runner:latest",
	} {
		model.BuildNumber = buildNumber
		assert.Equal(t, want, DefaultRunnerImage(), "BuildNumber %q", buildNumber)
	}
}

func TestConfiguredRunnerImageTreatsLegacyDefaultAsUnset(t *testing.T) {
	assert.Equal(t, "", configuredRunnerImage(nil))
	assert.Equal(t, "", configuredRunnerImage(model.NewPointer(" ")))
	assert.Equal(t, "", configuredRunnerImage(model.NewPointer(legacyDefaultRunnerImage)))
	assert.Equal(t, "", configuredRunnerImage(model.NewPointer(model.HarnessDefaultRunnerImage)))
	assert.Equal(t, "registry.example.com/runner:1", configuredRunnerImage(model.NewPointer(" registry.example.com/runner:1 ")))
}

func TestProvisionersUseReleaseRunnerImageForLegacyConfig(t *testing.T) {
	orig := model.BuildNumber
	t.Cleanup(func() { model.BuildNumber = orig })
	model.BuildNumber = "0.3.2"

	harness := model.HarnessSettings{}
	harness.SetDefaults()
	// The stored default follows the server too.
	assert.Equal(t, "ghcr.io/belov38/bettermost-runner:v0.3.2", K8sProvisionerConfigFromModel(harness, "https://chat.example.com", nil).RunnerImage)
	harness.RunnerImage = model.NewPointer(legacyDefaultRunnerImage)
	harness.K8s.RunnerImage = model.NewPointer(legacyDefaultRunnerImage)

	dockerCfg := DockerProvisionerConfigFromModel(harness, "https://chat.example.com", nil)
	assert.Equal(t, "ghcr.io/belov38/bettermost-runner:v0.3.2", dockerCfg.RunnerImage)
	k8sCfg := K8sProvisionerConfigFromModel(harness, "https://chat.example.com", nil)
	assert.Equal(t, "ghcr.io/belov38/bettermost-runner:v0.3.2", k8sCfg.RunnerImage)
}

func TestDockerRunnerImageFallsBackToK8sOnlyWhenBlank(t *testing.T) {
	orig := model.BuildNumber
	t.Cleanup(func() { model.BuildNumber = orig })
	model.BuildNumber = "0.3.2"

	harness := model.HarnessSettings{}
	harness.SetDefaults()
	harness.K8s.RunnerImage = model.NewPointer("registry.example.com/k8s-runner:1")

	// The stored Docker default means this release's runner, not "defer to K8s".
	assert.Equal(t, "ghcr.io/belov38/bettermost-runner:v0.3.2", DockerProvisionerConfigFromModel(harness, "https://chat.example.com", nil).RunnerImage)
	harness.RunnerImage = model.NewPointer(legacyDefaultRunnerImage)
	assert.Equal(t, "ghcr.io/belov38/bettermost-runner:v0.3.2", DockerProvisionerConfigFromModel(harness, "https://chat.example.com", nil).RunnerImage)
	harness.RunnerImage = model.NewPointer(" ")
	assert.Equal(t, "registry.example.com/k8s-runner:1", DockerProvisionerConfigFromModel(harness, "https://chat.example.com", nil).RunnerImage)
}
