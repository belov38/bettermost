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

func TestRespondHarnessRequestWithFilesRequiresPostPermissions(t *testing.T) {
	th := Setup(t).InitBasic(t)
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})
	agentStore := th.App.Srv().Store().AgentHarness()
	thread, _, err := th.App.AgentHarness().CreateThread(th.Context, th.BasicUser.Id, agents.CreateThreadRequest{DriverKind: model.AgentDriverCodex})
	require.NoError(t, err)
	run, err := agentStore.SaveRun(th.Context, &model.AgentRun{
		AgentThreadId:  thread.Id,
		DriverKind:     model.AgentDriverCodex,
		ResponsePostId: th.CreatePost(t).Id,
		Status:         model.AgentRunStatusWaitingInput,
	})
	require.NoError(t, err)
	question, err := agentStore.SaveRuntimeRequest(th.Context, &model.AgentRuntimeRequest{
		RunId:           run.Id,
		AgentThreadId:   thread.Id,
		NativeRequestId: model.NewId(),
		Kind:            model.AgentRuntimeRequestKindUserInput,
		Status:          model.AgentRuntimeRequestStatusPending,
	})
	require.NoError(t, err)

	respond := func(answer map[string]any) int {
		resp, _ := doAuthedJSONRequest(t, th.Client, http.MethodPost, "/api/v4/harness/requests/"+question.Id+"/respond", map[string]any{
			"status":   "answered",
			"response": map[string]any{"answers": map[string]any{"q1": answer}},
		})
		return resp.StatusCode
	}
	withFile := map[string]any{"custom": "This one", "file_ids": []string{model.NewId()}}
	require.Equal(t, http.StatusBadRequest, respond(withFile), "allowed to post, but the file does not exist")

	for _, permission := range []*model.Permission{model.PermissionCreatePost, model.PermissionUploadFile} {
		t.Run(permission.Id, func(t *testing.T) {
			th.RemovePermissionFromRole(t, permission.Id, model.ChannelUserRoleId)
			defer th.AddPermissionToRole(t, permission.Id, model.ChannelUserRoleId)
			require.Equal(t, http.StatusForbidden, respond(withFile))
			require.NotEqual(t, http.StatusForbidden, respond(map[string]any{"answers": []string{"Yes"}}), "a text answer creates no post")
		})
	}
}
