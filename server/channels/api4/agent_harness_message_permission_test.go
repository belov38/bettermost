// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
)

func TestHarnessMessagesRequirePostPermission(t *testing.T) {
	th := Setup(t).InitBasic(t)
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})
	thread, _, err := th.App.AgentHarness().CreateThread(th.Context, th.BasicUser.Id, agents.CreateThreadRequest{DriverKind: model.AgentDriverCodex})
	require.NoError(t, err)

	for path, body := range map[string]map[string]any{
		"steer":    {"message": "Use euros"},
		"turns":    {"prompt": "Use euros"},
		"messages": {"prompt": "Use euros"},
	} {
		t.Run(path, func(t *testing.T) {
			send := func() int {
				resp, _ := doAuthedJSONRequest(t, th.Client, http.MethodPost, "/api/v4/harness/threads/"+thread.Id+"/"+path, body)
				return resp.StatusCode
			}
			require.NotEqual(t, http.StatusForbidden, send())

			th.RemovePermissionFromRole(t, model.PermissionCreatePost.Id, model.ChannelUserRoleId)
			defer th.AddPermissionToRole(t, model.PermissionCreatePost.Id, model.ChannelUserRoleId)
			require.Equal(t, http.StatusForbidden, send())
		})
	}
}
