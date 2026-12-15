// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"regexp"
	"strings"

	"github.com/mattermost/mattermost/server/public/model"
)

const (
	runnerImageRepository = "ghcr.io/belov38/bettermost-runner"
	// The config default before runner images were published with every release. That image
	// never existed, so a config that still holds it means "use the default".
	legacyDefaultRunnerImage = "ghcr.io/bettermost/bettermost-runner:latest"
)

// Release builds stamp model.BuildNumber with the release without its leading "v":
// 0.3.2 or 0.3.3-nightly.20261216.11 (release/server.sh).
var releaseBuildNumber = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$`)

// DefaultRunnerImage is the runner image released together with this server build, so the
// server and its runners come from one release; dev builds use :latest.
func DefaultRunnerImage() string {
	if releaseBuildNumber.MatchString(model.BuildNumber) {
		return runnerImageRepository + ":v" + model.BuildNumber
	}
	return runnerImageRepository + ":latest"
}

// configuredRunnerImage returns the admin's runner image setting, or "" when it is unset or
// still holds the legacy default.
func configuredRunnerImage(setting *string) string {
	v := strings.TrimSpace(model.SafeDereference(setting))
	if v == legacyDefaultRunnerImage {
		return ""
	}
	return v
}
