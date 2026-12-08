// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func TestAgentHarnessPerUserAccessControlAndAdminAPI(t *testing.T) {
	th := Setup(t).InitBasic(t)
	th.LoginBasic(t)

	ctx := context.Background()
	adminClient := th.SystemAdminClient
	userA := th.BasicUser
	clientA := th.Client

	userB := th.BasicUser2
	clientB := th.CreateClient()
	th.LoginBasic2WithClient(t, clientB)

	// 1. Admin can inspect & configure per-user access even while HarnessSettings.Enable is false.
	resp, raw := doAuthedJSONRequest(t, adminClient, http.MethodGet, "/api/v4/harness/admin/users/"+userA.Id+"/access", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var accessResp adminUserHarnessAccessResponse
	require.NoError(t, json.Unmarshal(raw, &accessResp))
	assert.Equal(t, userA.Id, accessResp.UserID)
	assert.Equal(t, model.UserAgentHarnessAccessInherit, accessResp.Access)
	assert.Equal(t, model.HarnessAccessModeAll, accessResp.AccessMode)
	assert.False(t, accessResp.ServerEnabled)
	assert.False(t, accessResp.EffectiveEnabled)

	// 2. Non-admin receives 403 on GET list, GET user, and PUT user admin access endpoints.
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/admin/users/access", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/admin/users/"+userA.Id+"/access", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodPut, "/api/v4/harness/admin/users/"+userA.Id+"/access", map[string]string{
		"access": model.UserAgentHarnessAccessEnabled,
	})
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)

	// 3. Invalid access value and bot user are rejected with 400.
	resp, _ = doAuthedJSONRequest(t, adminClient, http.MethodPut, "/api/v4/harness/admin/users/"+userA.Id+"/access", map[string]string{
		"access": "superadmin",
	})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)

	bot, appErr := th.App.CreateBot(th.Context, &model.Bot{
		Username:    "testbot-" + model.NewId()[:8],
		DisplayName: "Test Bot",
		OwnerId:     th.SystemAdminUser.Id,
	})
	require.Nil(t, appErr)
	resp, _ = doAuthedJSONRequest(t, adminClient, http.MethodPut, "/api/v4/harness/admin/users/"+bot.UserId+"/access", map[string]string{
		"access": model.UserAgentHarnessAccessEnabled,
	})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)

	// Enable harness globally in "all" mode.
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
		cfg.HarnessSettings.AccessMode = new(model.HarnessAccessModeAll)
		cfg.TeamSettings.EnableOpenServer = new(true)
	})

	// 4. In "all" mode, userA can access harness endpoints by default.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	// Capture initial /users/me ETag before admin revocation.
	meInitial, meResp, err := clientA.GetMe(ctx, "")
	require.NoError(t, err)
	initialEtag := meResp.Etag
	assert.Equal(t, model.UserAgentHarnessAccessInherit, meInitial.Props[model.UserPropsKeyAgentHarnessAccess])

	// 5. Admin disables userA explicitly; must NOT provision an environment if none exists.
	resp, raw = doAuthedJSONRequest(t, adminClient, http.MethodPut, "/api/v4/harness/admin/users/"+userA.Id+"/access", map[string]string{
		"access": model.UserAgentHarnessAccessDisabled,
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &accessResp))
	assert.Equal(t, model.UserAgentHarnessAccessDisabled, accessResp.Access)
	assert.True(t, accessResp.ServerEnabled)
	assert.False(t, accessResp.EffectiveEnabled)

	_, envLookupErr := th.App.Srv().Store().AgentHarness().GetEnvironmentByOwner(th.Context, userA.Id)
	var nf *store.ErrNotFound
	assert.ErrorAs(t, envLookupErr, &nf, "revoking access must not provision an environment")

	// Disabled user gets 403 on harness & compat endpoints, and unavailable status on /api/v4/agents/status.
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/environment", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/agents/ai_bots", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/agents/status", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var statusResp model.AgentsIntegrityResponse
	require.NoError(t, json.Unmarshal(raw, &statusResp))
	assert.False(t, statusResp.Available)

	// 6. Privacy, ETag freshness, and self-visibility:
	// - userA sees fresh override via /users/me even when passing previous ETag (no stale 304!)
	meA, meRespAfter, err := clientA.GetMe(ctx, initialEtag)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, meRespAfter.StatusCode)
	assert.NotEqual(t, initialEtag, meRespAfter.Etag)
	assert.Equal(t, model.UserAgentHarnessAccessDisabled, meA.Props[model.UserPropsKeyAgentHarnessAccess])

	// - Non-admin peer (userB) does NOT see userA's override via GET /users/{id}
	asPeerA, _, err := clientB.GetUser(ctx, userA.Id, "")
	require.NoError(t, err)
	assert.NotContains(t, asPeerA.Props, model.UserPropsKeyAgentHarnessAccess)

	// - Users.Props in database does NOT persist agent_harness_access (authoritative storage is Systems).
	rawDBUserA, appErr := th.App.GetUser(th.Context, userA.Id)
	require.Nil(t, appErr)
	assert.NotContains(t, rawDBUserA.Props, model.UserPropsKeyAgentHarnessAccess)

	// 7. Non-admin cannot forge or undo admin revocation via PatchUser, UpdateUser, or self-signup,
	//    and editing own profile still returns self's authoritative override!
	patchedProps := model.StringMap{
		model.UserPropsKeyAgentHarnessAccess: model.UserAgentHarnessAccessEnabled,
	}
	patchedResp, _, err := clientA.PatchUser(ctx, userA.Id, &model.UserPatch{
		Nickname: new("Alice Updated"),
		Props:    patchedProps,
	})
	require.NoError(t, err)
	assert.Equal(t, model.UserAgentHarnessAccessDisabled, patchedResp.Props[model.UserPropsKeyAgentHarnessAccess])

	meAfterPatch, _, err := clientA.GetMe(ctx, "")
	require.NoError(t, err)
	assert.Equal(t, model.UserAgentHarnessAccessDisabled, meAfterPatch.Props[model.UserPropsKeyAgentHarnessAccess])

	meAfterPatch.Props = model.StringMap{
		model.UserPropsKeyAgentHarnessAccess: model.UserAgentHarnessAccessEnabled,
	}
	updatedResp, _, err := clientA.UpdateUser(ctx, meAfterPatch)
	require.NoError(t, err)
	assert.Equal(t, model.UserAgentHarnessAccessDisabled, updatedResp.Props[model.UserPropsKeyAgentHarnessAccess])

	anonClient := th.CreateClient()
	signedUp, _, err := anonClient.CreateUser(ctx, &model.User{
		Email:    "forger-" + model.NewId()[:8] + "@example.com",
		Username: "forger" + model.NewId()[:8],
		Password: "Password123!",
		Props: model.StringMap{
			model.UserPropsKeyAgentHarnessAccess: model.UserAgentHarnessAccessEnabled,
		},
	})
	require.NoError(t, err)
	storedSignedUp, appErr := th.App.GetUser(th.Context, signedUp.Id)
	require.Nil(t, appErr)
	assert.NotContains(t, storedSignedUp.Props, model.UserPropsKeyAgentHarnessAccess)

	// 8. Pre-existing legacy Users.Props["agent_harness_access"] = "enabled" in DB MUST NOT grant access in allowlist mode.
	legacyUser := th.CreateUser(t)
	legacyUserCopy := legacyUser.DeepCopy()
	legacyUserCopy.Props = model.StringMap{model.UserPropsKeyAgentHarnessAccess: model.UserAgentHarnessAccessEnabled}
	_, saveLegacyErr := th.App.UpdateUser(th.Context, legacyUserCopy, false)
	require.Nil(t, saveLegacyErr)

	legacyClient := th.CreateClient()
	_, _, err = legacyClient.Login(ctx, legacyUser.Email, legacyUser.Password)
	require.NoError(t, err)

	// 9. Disabled user in a shared channel can still view HTML widgets posted by a teammate.
	sharedChan := th.BasicChannel
	mcpSrv := th.App.AgentHarnessMCP()
	require.NotNil(t, mcpSrv)
	artifact, saveErr := mcpSrv.SaveHTMLArtifact(th.Context, &agents.HTMLArtifact{
		ThreadID:    model.NewId(),
		RunID:       model.NewId(),
		OwnerUserID: userB.Id,
		ChannelID:   sharedChan.Id,
		Title:       "Shared Dashboard",
		HTML:        `<section><h1>Metrics</h1></section>`,
	})
	require.NoError(t, saveErr)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/artifacts/"+artifact.ID, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), "Metrics")

	// 10. Switch to "allowlist" mode: inherit userB and legacy-prop user are blocked; explicitly enabled userA is allowed.
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.AccessMode = new(model.HarnessAccessModeAllowlist)
	})

	resp, _ = doAuthedJSONRequest(t, clientB, http.MethodGet, "/api/v4/harness/threads", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	resp, _ = doAuthedJSONRequest(t, legacyClient, http.MethodGet, "/api/v4/harness/threads", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)

	resp, raw = doAuthedJSONRequest(t, adminClient, http.MethodPut, "/api/v4/harness/admin/users/"+userA.Id+"/access", map[string]string{
		"access": model.UserAgentHarnessAccessEnabled,
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &accessResp))
	assert.Equal(t, model.UserAgentHarnessAccessEnabled, accessResp.Access)
	assert.Equal(t, model.HarnessAccessModeAllowlist, accessResp.AccessMode)
	assert.True(t, accessResp.EffectiveEnabled)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	// 11. Server-side filtered & paginated admin list endpoint works across all filters and excludes bots.
	resp, raw = doAuthedJSONRequest(t, adminClient, http.MethodGet, "/api/v4/harness/admin/users/access?filter=enabled&page=0&per_page=10", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var listResp adminUsersHarnessAccessListResponse
	require.NoError(t, json.Unmarshal(raw, &listResp))
	assert.Equal(t, model.HarnessAccessModeAllowlist, listResp.AccessMode)
	assert.True(t, listResp.ServerEnabled)
	require.Len(t, listResp.Users, 1)
	assert.Equal(t, userA.Id, listResp.Users[0].UserID)
	assert.Equal(t, model.UserAgentHarnessAccessEnabled, listResp.Users[0].Access)
	assert.True(t, listResp.Users[0].EffectiveEnabled)

	// Paginated filter=all with per_page=1 returns has_more=true and never includes bots.
	resp, raw = doAuthedJSONRequest(t, adminClient, http.MethodGet, "/api/v4/harness/admin/users/access?filter=all&page=0&per_page=1", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &listResp))
	assert.Len(t, listResp.Users, 1)
	assert.True(t, listResp.HasMore)
	assert.NotEqual(t, bot.UserId, listResp.Users[0].UserID)

	// 12. Resetting userA back to "inherit" removes the Systems entry and disables access in allowlist mode.
	resp, raw = doAuthedJSONRequest(t, adminClient, http.MethodPut, "/api/v4/harness/admin/users/"+userA.Id+"/access", map[string]string{
		"access": model.UserAgentHarnessAccessInherit,
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &accessResp))
	assert.Equal(t, model.UserAgentHarnessAccessInherit, accessResp.Access)
	assert.False(t, accessResp.EffectiveEnabled)

	meReset, _, err := clientA.GetMe(ctx, "")
	require.NoError(t, err)
	assert.Equal(t, model.UserAgentHarnessAccessInherit, meReset.Props[model.UserPropsKeyAgentHarnessAccess])

	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads", nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
}
