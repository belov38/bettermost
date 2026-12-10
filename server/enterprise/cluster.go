// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package enterprise

import (
	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform/pgcluster"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

func init() {
	platform.RegisterClusterInterface(func(ps *platform.PlatformService) einterfaces.ClusterInterface {
		if ps == nil {
			return nil
		}
		cfg := ps.Config()
		if cfg == nil {
			return nil
		}
		if !model.SafeDereference(cfg.ClusterSettings.Enable) {
			return nil
		}
		if model.SafeDereference(cfg.SqlSettings.DriverName) != model.DatabaseDriverPostgres {
			return nil
		}
		return pgcluster.New(ps)
	})
}
