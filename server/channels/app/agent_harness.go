// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"sort"
	"strings"
	"sync"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	agentHarnessSystemBotIDKey                = "agent_harness_system_bot_id"
	agentHarnessSystemBotOwner                = "bettermost-agent-harness"
	clusterEventAgentHarnessEnforceUserAccess = model.ClusterEvent("agent_harness_enforce_user_access")
)

type skipHarnessPostHookKey struct{}

func withSkipHarnessPostHook(rctx request.CTX) request.CTX {
	return rctx.WithContext(context.WithValue(rctx.Context(), skipHarnessPostHookKey{}, true))
}

func shouldSkipHarnessPostHook(rctx request.CTX) bool {
	if rctx == nil || rctx.Context() == nil {
		return false
	}
	v, _ := rctx.Context().Value(skipHarnessPostHookKey{}).(bool)
	return v
}

type harnessAppHost struct {
	ch    *Channels
	botMu sync.Mutex
}

func (h *harnessAppHost) app() *App {
	return New(ServerConnector(h.ch))
}

func (h *harnessAppHost) Config() *model.Config {
	return h.ch.cfgSvc.Config()
}

func (h *harnessAppHost) Logger() mlog.LoggerIFace {
	return h.ch.srv.Log()
}

func (h *harnessAppHost) Publish(evt *model.WebSocketEvent) {
	h.app().Publish(evt)
}

func (h *harnessAppHost) PublishWithContext(ctx context.Context, evt *model.WebSocketEvent) error {
	return h.ch.srv.Platform().PublishWithContext(ctx, evt)
}

func (h *harnessAppHost) GetUserAgentHarnessAccessOverride(rctx request.CTX, userID string) (string, error) {
	override, appErr := h.app().GetUserAgentHarnessAccessOverride(rctx, userID)
	if appErr != nil {
		return "", appErr
	}
	return override, nil
}

// EnsureSystemAgentBot resolves the trusted system-owned native AI agent bot ID from the System store,
// creating a fresh system-owned bot (OwnerId == "", IsAgent == true) on first use.
// If an untrusted user or user-owned/plugin bot already occupies the configured username, it fails closed.
func (h *harnessAppHost) EnsureSystemAgentBot(rctx request.CTX, username, displayName string) (*model.Bot, error) {
	h.botMu.Lock()
	defer h.botMu.Unlock()

	a := h.app()

	// 1. Check trusted System store record first.
	if sysRow, err := a.Srv().Store().System().GetByName(agentHarnessSystemBotIDKey); err == nil && sysRow != nil && sysRow.Value != "" {
		bot, appErr := a.GetBot(rctx, sysRow.Value, true)
		if appErr == nil && bot != nil {
			if bot.DeleteAt != 0 {
				if reenabled, actErr := a.UpdateBotActive(rctx, bot.UserId, true); actErr == nil && reenabled != nil {
					bot = reenabled
				}
			}
			if !bot.IsAgent {
				bot.IsAgent = true
				if updated, updErr := a.Srv().Store().Bot().Update(bot); updErr == nil && updated != nil {
					bot = updated
				}
			}
			return bot, nil
		}
	}

	// 2. If a user already occupies the configured username, ONLY self-heal if it is our own
	// trusted system-owned agent bot whose System-store pointer failed to save on an earlier attempt;
	// otherwise fail closed and never adopt untrusted users/bots.
	if existingUser, appErr := a.GetUserByUsername(username); appErr == nil && existingUser != nil {
		if existingUser.IsBot {
			if existingBot, botErr := a.GetBot(rctx, existingUser.Id, true); botErr == nil && existingBot != nil &&
				existingBot.IsAgent && existingBot.OwnerId == agentHarnessSystemBotOwner {
				if existingBot.DeleteAt != 0 {
					if reenabled, actErr := a.UpdateBotActive(rctx, existingBot.UserId, true); actErr == nil && reenabled != nil {
						existingBot = reenabled
					}
				}
				if err := a.Srv().Store().System().SaveOrUpdate(&model.System{
					Name:  agentHarnessSystemBotIDKey,
					Value: existingBot.UserId,
				}); err != nil {
					return nil, err
				}
				return existingBot, nil
			}
		}
		h.Logger().Error("Refusing to adopt pre-existing account for agent harness system bot",
			mlog.String("username", username),
			mlog.String("existing_user_id", existingUser.Id),
		)
		return nil, agents.ErrSystemBotCollision
	} else if appErr != nil && appErr.StatusCode != http.StatusNotFound {
		return nil, appErr
	}

	// 3. Create a fresh system-owned agent bot (OwnerId == agentHarnessSystemBotOwner, IsAgent == true).
	botDef := &model.Bot{
		Username:    username,
		DisplayName: displayName,
		Description: "Bettermost Native AI Agent",
		OwnerId:     agentHarnessSystemBotOwner,
		IsAgent:     true,
	}

	user, nErr := a.Srv().Store().User().Save(rctx, model.UserFromBot(botDef))
	if nErr != nil {
		// Handle concurrent creation on another cluster node: re-read trusted System key once.
		if sysRow, sysErr := a.Srv().Store().System().GetByName(agentHarnessSystemBotIDKey); sysErr == nil && sysRow != nil && sysRow.Value != "" {
			if bot, appErr := a.GetBot(rctx, sysRow.Value, true); appErr == nil && bot != nil {
				return bot, nil
			}
		}
		var invErr *store.ErrInvalidInput
		if errors.As(nErr, &invErr) && invErr.Field == "username" {
			return nil, agents.ErrSystemBotCollision
		}
		return nil, nErr
	}

	botDef.UserId = user.Id
	savedBot, nErr := a.Srv().Store().Bot().Save(botDef)
	if nErr != nil {
		if delErr := a.Srv().Store().User().PermanentDelete(rctx, user.Id); delErr != nil {
			h.Logger().Error("Failed to clean up orphan user after agent bot save failure", mlog.Err(delErr))
		}
		return nil, nErr
	}

	if err := a.Srv().Store().System().SaveOrUpdate(&model.System{
		Name:  agentHarnessSystemBotIDKey,
		Value: savedBot.UserId,
	}); err != nil {
		return nil, err
	}

	return savedBot, nil
}

func (h *harnessAppHost) GetOrCreateDirectChannel(rctx request.CTX, userID, botUserID string) (*model.Channel, error) {
	ch, appErr := h.app().GetOrCreateDirectChannel(rctx, userID, botUserID)
	if appErr != nil {
		return nil, appErr
	}
	return ch, nil
}

func (h *harnessAppHost) GetChannel(rctx request.CTX, channelID string) (*model.Channel, error) {
	ch, appErr := h.app().GetChannel(rctx, channelID)
	if appErr != nil {
		return nil, appErr
	}
	return ch, nil
}

func (h *harnessAppHost) GetUser(rctx request.CTX, userID string) (*model.User, error) {
	u, appErr := h.app().GetUser(rctx, userID)
	if appErr != nil {
		return nil, appErr
	}
	return u, nil
}

func (h *harnessAppHost) CreatePost(rctx request.CTX, post *model.Post) (*model.Post, error) {
	a := h.app()
	channel, appErr := a.GetChannel(rctx, post.ChannelId)
	if appErr != nil {
		return nil, appErr
	}
	flags := model.CreatePostFlags{
		TriggerWebhooks: false,
	}
	// Honor trusted bot-originated silent_notification requests on private Agent Center DM
	// channels through CreatePostFlags so App.CreatePost preserves silent_notification after
	// SanitizeProps and suppresses sound/desktop/push notifications.
	if silent, ok := post.GetProp(model.PostPropsSilentNotification).(bool); ok && silent && a.isAgentHarnessPrivateDMChannel(channel) {
		flags.SilentNotification = true
	}
	// Mark rctx so App.CreatePost skips the async HandleUserPost hook for posts already managed by Orchestrator.
	saved, _, appErr := a.CreatePost(withSkipHarnessPostHook(rctx), post, channel, flags)
	if appErr != nil {
		return nil, appErr
	}
	return saved, nil
}

func (h *harnessAppHost) GetPost(rctx request.CTX, postID string) (*model.Post, error) {
	// User-visible post reads MUST run App.GetSinglePost (preserving MessagesWillBeConsumed
	// redaction hooks and accessibility checks for conversation responses & previews) (Major #4).
	p, appErr := h.app().GetSinglePost(rctx, postID, false)
	if appErr != nil {
		return nil, appErr
	}
	return p, nil
}

// GetPostMasterRaw reads the authoritative post directly from the master post store WITHOUT
// running MessagesWillBeConsumed display hooks, for projection hydration and terminal post repair (Major #4).
func (h *harnessAppHost) GetPostMasterRaw(rctx request.CTX, postID string) (*model.Post, error) {
	p, err := h.app().Srv().Store().Post().GetSingle(store.RequestContextWithMaster(rctx), postID, true)
	if err != nil {
		return nil, err
	}
	if p.DeleteAt != 0 {
		return nil, store.NewErrNotFound("Post", postID)
	}
	return p, nil
}

// FilterPostForDisplay applies MessagesWillBeConsumed display hooks to a cloned post without
// reading from the store, used to redact live stream snapshots, persisted text turn items,
// and thread titles before returning them to clients (Major #3).
func (h *harnessAppHost) FilterPostForDisplay(rctx request.CTX, post *model.Post) *model.Post {
	if post == nil {
		return nil
	}
	cp := post.Clone()
	h.app().applyPostWillBeConsumedHook(rctx, &cp)
	return cp
}

func (h *harnessAppHost) DeletePost(rctx request.CTX, postID string, deleteByID string) error {
	_, appErr := h.app().DeletePost(rctx, postID, deleteByID)
	if appErr != nil {
		return appErr
	}
	return nil
}

func (h *harnessAppHost) UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, _ bool) error {
	a := h.app()
	existing, err := a.Srv().Store().Post().GetSingle(store.RequestContextWithMaster(rctx), postID, true)
	if err != nil {
		return err
	}
	if existing.DeleteAt != 0 {
		return store.NewErrNotFound("Post", postID)
	}
	updated := existing.Clone()
	// Never overwrite a non-empty persisted response with an empty string (e.g. on replay after stream eviction).
	if message != "" || existing.Message == "" {
		updated.Message = message
	}
	for k, v := range props {
		updated.AddProp(k, v)
	}
	_, _, appErr := a.UpdatePost(rctx, updated, nil)
	if appErr != nil {
		return appErr
	}
	return nil
}

// UpdateResponsePostIfUnmodified applies a terminal response-post write through the full
// App.UpdatePost path (preserving MessageWillBeUpdated hooks, edit-history archiving, root-post
// revision updates, and post-commit broadcast) with row-locked CAS preconditions on
// expectedUpdateAt and nonterminal harness_status (Majors #1, #5 & #8).
func (h *harnessAppHost) UpdateResponsePostIfUnmodified(rctx request.CTX, postID string, expectedUpdateAt int64, message string, props model.StringInterface, _ bool) error {
	a := h.app()
	masterCtx := store.RequestContextWithMaster(rctx)
	// Read the authoritative post directly from the master store WITHOUT running
	// MessagesWillBeConsumed so display-only read-hook mutations are never persisted back to PostgreSQL (Major #5).
	existing, storeErr := a.Srv().Store().Post().GetSingle(masterCtx, postID, true)
	if storeErr != nil {
		return storeErr
	}
	if existing.DeleteAt != 0 {
		return store.NewErrNotFound("Post", postID)
	}
	if expectedUpdateAt > 0 && existing.UpdateAt != expectedUpdateAt {
		return agents.ErrPostUpdateConflict
	}
	if statusStr, _ := existing.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
		return agents.ErrPostUpdateConflict
	}
	updated := existing.Clone()
	// Never overwrite a non-empty persisted response with an empty string (e.g. on replay after stream eviction).
	if message != "" || existing.Message == "" {
		updated.Message = message
	}
	for k, v := range props {
		updated.AddProp(k, v)
	}
	_, _, appErr := a.UpdatePost(masterCtx, updated, &model.UpdatePostOptions{
		ExpectedUpdateAt:          expectedUpdateAt,
		RequireNonTerminalHarness: true,
	})
	if appErr != nil {
		if appErr.StatusCode == http.StatusConflict {
			return agents.ErrPostUpdateConflict
		}
		if _, ok := errors.AsType[*store.ErrConflict](appErr); ok {
			return agents.ErrPostUpdateConflict
		}
		return appErr
	}
	return nil
}

func (h *harnessAppHost) GetReplyCount(_ request.CTX, rootPostID string) (int64, error) {
	thread, err := h.ch.srv.Store().Thread().Get(rootPostID)
	if err != nil || thread == nil {
		return 0, nil
	}
	return thread.ReplyCount, nil
}

func (h *harnessAppHost) GetFileInfo(rctx request.CTX, fileID string) (*model.FileInfo, error) {
	fi, appErr := h.app().GetFileInfo(rctx, fileID)
	if appErr != nil {
		return nil, appErr
	}
	return fi, nil
}

// CanUserInvokeChannelAgent verifies that userID is a member of channelID and has
// both read and write permissions (including ABAC) for that channel.
func (h *harnessAppHost) CanUserInvokeChannelAgent(rctx request.CTX, userID, channelID string) (bool, error) {
	if userID == "" || channelID == "" {
		return false, nil
	}
	a := h.app()
	ch, appErr := a.GetChannel(rctx, channelID)
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return false, nil
		}
		return false, appErr
	}
	if ch == nil || ch.DeleteAt != 0 {
		return false, nil
	}
	if _, memberErr := a.GetChannelMember(rctx, channelID, userID); memberErr != nil {
		if memberErr.StatusCode == http.StatusNotFound {
			return false, nil
		}
		return false, memberErr
	}
	if !a.CanOwnerReadChannel(rctx, userID, ch) {
		return false, nil
	}
	if ok, _ := a.HasPermissionToChannel(rctx, userID, channelID, model.PermissionCreatePost); !ok {
		return false, nil
	}
	if !a.EnforceChannelWriteAccess(rctx, userID, ch) {
		return false, nil
	}
	return true, nil
}

// CanOwnerReadChannel checks full channel read-content parity (PermissionReadChannelContent,
// public-channel team rule, and ABAC HasChannelReadAccess) and additionally requires explicit
// channel membership for Private/DM/GM channels so an AI agent never inherits system-admin
// super-read over another user's private channels, DMs, or GMs.
func (a *App) CanOwnerReadChannel(rctx request.CTX, ownerUserID string, channel *model.Channel) bool {
	if channel == nil || ownerUserID == "" {
		return false
	}
	hasPerm, isMember := a.HasPermissionToReadChannel(rctx, ownerUserID, channel)
	if !hasPerm {
		return false
	}
	if channel.Type != model.ChannelTypeOpen && channel.Type != model.ChannelTypeOpenBoard && !isMember {
		return false
	}
	return true
}

func (h *harnessAppHost) VerifyOwnerChannelReadAccess(rctx request.CTX, ownerUserID, channelID string) error {
	a := h.app()
	ch, appErr := a.GetChannel(rctx, channelID)
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return agents.ErrScopedTokenRevoked
		}
		return appErr
	}
	if !a.CanOwnerReadChannel(rctx, ownerUserID, ch) {
		return agents.ErrScopedTokenMismatch
	}
	return nil
}

// --- agents.MCPHost implementation (strictly enforces owner_user_id permissions) ---

func mcpSummaryFromPost(p *model.Post) agents.MCPPostSummary {
	var fileIDs []string
	if len(p.FileIds) > 0 {
		fileIDs = append([]string(nil), p.FileIds...)
	}
	return agents.MCPPostSummary{
		ID:        p.Id,
		ChannelID: p.ChannelId,
		RootID:    p.RootId,
		UserID:    p.UserId,
		Message:   p.Message,
		CreateAt:  p.CreateAt,
		FileIDs:   fileIDs,
	}
}

func (h *harnessAppHost) GetThreadPostsForUser(rctx request.CTX, ownerUserID, rootPostID string, limit int) ([]agents.MCPPostSummary, error) {
	a := h.app()
	rootPost, appErr := a.GetSinglePost(rctx, rootPostID, false)
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return nil, agents.ErrMCPNotFound
		}
		return nil, appErr
	}
	ch, appErr := a.GetChannel(rctx, rootPost.ChannelId)
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return nil, agents.ErrMCPNotFound
		}
		return nil, appErr
	}
	if !a.CanOwnerReadChannel(rctx, ownerUserID, ch) {
		return nil, agents.ErrMCPForbidden
	}

	opts := model.GetPostsOptions{
		PerPage:   limit,
		Direction: "down",
	}
	postList, appErr := a.GetPostThread(rctx, rootPostID, opts, ownerUserID)
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return nil, agents.ErrMCPNotFound
		}
		return nil, appErr
	}

	posts := make([]*model.Post, 0, len(postList.Posts))
	for _, p := range postList.Posts {
		if p == nil || p.DeleteAt != 0 {
			continue
		}
		posts = append(posts, p)
	}
	// Sort chronologically (CreateAt ASC, tie-break Id ASC) BEFORE applying limit so selection is deterministic.
	sort.Slice(posts, func(i, j int) bool {
		if posts[i].CreateAt != posts[j].CreateAt {
			return posts[i].CreateAt < posts[j].CreateAt
		}
		return posts[i].Id < posts[j].Id
	})
	if limit > 0 && len(posts) > limit {
		posts = posts[:limit]
	}

	out := make([]agents.MCPPostSummary, 0, len(posts))
	for _, p := range posts {
		out = append(out, mcpSummaryFromPost(p))
	}
	return out, nil
}

func (h *harnessAppHost) GetChannelMessagesForUser(rctx request.CTX, ownerUserID, channelID string, limit int) ([]agents.MCPPostSummary, error) {
	a := h.app()
	ch, appErr := a.GetChannel(rctx, channelID)
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return nil, agents.ErrMCPNotFound
		}
		return nil, appErr
	}
	if !a.CanOwnerReadChannel(rctx, ownerUserID, ch) {
		return nil, agents.ErrMCPForbidden
	}

	postList, appErr := a.GetPostsPage(rctx, model.GetPostsOptions{
		ChannelId: channelID,
		Page:      0,
		PerPage:   limit,
	})
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return nil, agents.ErrMCPNotFound
		}
		return nil, appErr
	}
	out := make([]agents.MCPPostSummary, 0, len(postList.Order))
	for _, id := range postList.Order {
		p := postList.Posts[id]
		if p == nil || p.DeleteAt != 0 {
			continue
		}
		out = append(out, mcpSummaryFromPost(p))
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (h *harnessAppHost) SearchPostsForUser(rctx request.CTX, ownerUserID, query, teamID string, limit int) ([]agents.MCPPostSummary, error) {
	a := h.app()
	if teamID != "" && !a.HasPermissionToTeam(rctx, ownerUserID, teamID, model.PermissionViewTeam) {
		return nil, agents.ErrMCPForbidden
	}
	results, _, appErr := a.SearchPostsForUser(rctx, query, ownerUserID, teamID, false, false, 0, 0, limit)
	if appErr != nil {
		return nil, appErr
	}
	if results == nil || results.PostList == nil {
		return []agents.MCPPostSummary{}, nil
	}
	out := make([]agents.MCPPostSummary, 0, len(results.Order))
	for _, id := range results.Order {
		p := results.Posts[id]
		if p == nil || p.DeleteAt != 0 {
			continue
		}
		out = append(out, mcpSummaryFromPost(p))
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (h *harnessAppHost) ListChannelsForUser(rctx request.CTX, ownerUserID, teamID string, limit int) ([]agents.MCPChannelSummary, error) {
	a := h.app()
	var channels model.ChannelList
	var appErr *model.AppError
	if teamID != "" {
		if !a.HasPermissionToTeam(rctx, ownerUserID, teamID, model.PermissionViewTeam) {
			return nil, agents.ErrMCPForbidden
		}
		channels, appErr = a.GetChannelsForTeamForUser(rctx, teamID, ownerUserID, &model.ChannelSearchOpts{
			IncludeDeleted: false,
			Page:           new(0),
			PerPage:        new(limit),
		})
	} else {
		channels, appErr = a.GetChannelsForUser(rctx, ownerUserID, false, 0, limit, "")
	}
	if appErr != nil {
		return nil, appErr
	}
	out := make([]agents.MCPChannelSummary, 0, len(channels))
	for _, ch := range channels {
		if ch == nil || ch.DeleteAt != 0 {
			continue
		}
		out = append(out, agents.MCPChannelSummary{
			ID:          ch.Id,
			TeamID:      ch.TeamId,
			Name:        ch.Name,
			DisplayName: ch.DisplayName,
			Type:        string(ch.Type),
			Purpose:     ch.Purpose,
			Header:      ch.Header,
		})
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (h *harnessAppHost) GetUserProfile(rctx request.CTX, ownerUserID, userID, username string) (*agents.MCPUserProfile, error) {
	a := h.app()
	var user *model.User
	var appErr *model.AppError
	if userID != "" {
		user, appErr = a.GetUser(rctx, userID)
	} else {
		user, appErr = a.GetUserByUsername(username)
	}
	if appErr != nil {
		if appErr.StatusCode == http.StatusNotFound {
			return nil, agents.ErrMCPNotFound
		}
		return nil, appErr
	}
	if user == nil {
		return nil, agents.ErrMCPNotFound
	}

	canSee, appErr := a.UserCanSeeOtherUser(rctx, ownerUserID, user.Id)
	if appErr != nil {
		return nil, appErr
	}
	if !canSee {
		return nil, agents.ErrMCPNotFound
	}

	sanitized := user.DeepCopy()
	if ownerUserID == sanitized.Id {
		sanitized.Sanitize(map[string]bool{})
	} else {
		a.SanitizeProfile(sanitized, false)
	}

	return &agents.MCPUserProfile{
		ID:        sanitized.Id,
		Username:  sanitized.Username,
		FirstName: sanitized.FirstName,
		LastName:  sanitized.LastName,
		Nickname:  sanitized.Nickname,
		Position:  sanitized.Position,
		IsBot:     sanitized.IsBot,
	}, nil
}

func (h *harnessAppHost) PostThreadReply(rctx request.CTX, ownerUserID, botUserID, channelID, rootPostID, message string, fileIDs []string) (*agents.MCPPostSummary, error) {
	a := h.app()

	auditRec := a.MakeAuditRecord(rctx, model.AuditEventCreatePost, model.AuditStatusFail)
	auditRec.Actor.UserId = ownerUserID
	model.AddEventParameterToAuditRec(auditRec, "channel_id", channelID)
	model.AddEventParameterToAuditRec(auditRec, "root_post_id", rootPostID)
	model.AddEventParameterToAuditRec(auditRec, "bot_user_id", botUserID)
	model.AddEventParameterToAuditRec(auditRec, "via", "agent_harness_mcp")
	var auditErr *model.AppError
	defer func() {
		if auditErr != nil {
			a.LogAuditRec(rctx, auditRec, auditErr)
		} else {
			a.LogAuditRec(rctx, auditRec, nil)
		}
	}()
	failAudit := func(id string, status int, detail string) {
		auditErr = model.NewAppError("harnessAppHost.PostThreadReply", id, nil, detail, status)
	}

	ch, appErr := a.GetChannel(rctx, channelID)
	if appErr != nil {
		auditErr = appErr
		if appErr.StatusCode == http.StatusNotFound {
			return nil, agents.ErrMCPNotFound
		}
		return nil, appErr
	}
	if ch.DeleteAt != 0 {
		failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "channel is archived")
		return nil, agents.ErrMCPForbidden
	}
	restrictDM, appErr := a.CheckIfChannelIsRestrictedDM(rctx, ch)
	if appErr != nil {
		auditErr = appErr
		return nil, appErr
	}
	if restrictDM {
		failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "restricted dm")
		return nil, agents.ErrMCPForbidden
	}

	owner, ownerErr := a.GetUser(rctx, ownerUserID)
	if ownerErr != nil || owner == nil || owner.DeleteAt != 0 {
		failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "owner unavailable or deactivated")
		return nil, agents.ErrMCPForbidden
	}
	if ok, _ := a.HasPermissionToChannel(rctx, ownerUserID, channelID, model.PermissionCreatePost); !ok {
		failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "owner lacks create_post permission")
		return nil, agents.ErrMCPForbidden
	}
	if !a.EnforceChannelWriteAccess(rctx, ownerUserID, ch) {
		failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "owner denied channel write access")
		return nil, agents.ErrMCPForbidden
	}
	if ok, _ := a.HasPermissionToChannel(rctx, botUserID, channelID, model.PermissionCreatePost); !ok {
		failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "bot lacks create_post permission")
		return nil, agents.ErrMCPForbidden
	}

	validatedFiles := make([]string, 0, len(fileIDs))
	if len(fileIDs) > 0 {
		if !model.SafeDereference(a.Config().FileSettings.EnableFileAttachments) {
			failAudit("api.file.attachments.disabled.app_error", http.StatusForbidden, "file attachments disabled")
			return nil, agents.ErrMCPForbidden
		}
		if ok, _ := a.HasPermissionToChannel(rctx, ownerUserID, channelID, model.PermissionUploadFile); !ok {
			failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "owner lacks upload_file permission")
			return nil, agents.ErrMCPForbidden
		}
		if !a.HasPermissionToChannelAction(rctx, owner.Id, owner.Roles, channelID, model.AccessControlPolicyActionUploadFileAttachment) {
			failAudit("api.file.upload_file.abac_denied.app_error", http.StatusForbidden, "abac upload denied")
			return nil, agents.ErrMCPForbidden
		}

		for _, rawFID := range fileIDs {
			fid := strings.TrimSpace(rawFID)
			if fid == "" {
				continue
			}
			fi, fiErr := a.GetFileInfo(rctx, fid)
			if fiErr != nil || fi == nil {
				failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "file not found")
				return nil, agents.ErrMCPForbidden
			}
			if fi.DeleteAt != 0 || fi.ChannelId != channelID || (fi.PostId != "" && fi.PostId != rootPostID) {
				failAudit("api.agent_harness.permission.app_error", http.StatusForbidden, "file not authorized for channel")
				return nil, agents.ErrMCPForbidden
			}
			validatedFiles = append(validatedFiles, fi.Id)
		}
	}

	post, err := h.CreatePost(rctx, &model.Post{
		UserId:    botUserID,
		ChannelId: channelID,
		RootId:    rootPostID,
		Message:   message,
		FileIds:   validatedFiles,
	})
	if err != nil {
		var postAppErr *model.AppError
		if errors.As(err, &postAppErr) {
			auditErr = postAppErr
		} else {
			failAudit("api.agent_harness.internal.app_error", http.StatusInternalServerError, err.Error())
		}
		return nil, err
	}
	model.AddEventParameterToAuditRec(auditRec, "post_id", post.Id)
	auditRec.Success()
	summary := mcpSummaryFromPost(post)
	return &summary, nil
}

var (
	_ agents.AppHost                   = (*harnessAppHost)(nil)
	_ agents.MCPHost                   = (*harnessAppHost)(nil)
	_ agents.ScopedTokenChannelChecker = (*harnessAppHost)(nil)
)

func resolveActiveProvisionerMode(cfg *model.Config) model.AgentProvisionerKind {
	if cfg == nil {
		return model.AgentProvisionerExternal
	}
	mode := model.AgentProvisionerKind(strings.TrimSpace(model.SafeDereference(cfg.HarnessSettings.ProvisionerMode)))
	switch mode {
	case model.AgentProvisionerDocker:
		return model.AgentProvisionerDocker
	case model.AgentProvisionerK8s:
		return model.AgentProvisionerK8s
	case model.AgentProvisionerExternal:
		return model.AgentProvisionerExternal
	default:
		if cfg.HarnessSettings.K8s != nil && model.SafeDereference(cfg.HarnessSettings.K8s.Enable) {
			return model.AgentProvisionerK8s
		}
		return model.AgentProvisionerExternal
	}
}

func (ch *Channels) newAgentHarnessProvisioner() agents.EnvironmentProvisioner {
	var cfg *model.Config
	if ch.cfgSvc != nil {
		cfg = ch.cfgSvc.Config()
	}
	siteURL := ""
	if cfg != nil {
		siteURL = model.SafeDereference(cfg.ServiceSettings.SiteURL)
	}
	switch resolveActiveProvisionerMode(cfg) {
	case model.AgentProvisionerDocker:
		dockerCfg := agents.DockerProvisionerConfigFromModel(cfg.HarnessSettings, siteURL, ch.srv.Log())
		prov, err := agents.NewDockerProvisioner(dockerCfg)
		if err != nil {
			ch.srv.Log().Error("Failed to initialize Docker agent harness provisioner; failing closed",
				mlog.String("socket_path", dockerCfg.SocketPath),
				mlog.Err(err),
			)
			return agents.NewUnavailableDockerProvisioner(err)
		}
		ch.srv.Log().Info("Initialized Docker agent harness provisioner",
			mlog.String("socket_path", dockerCfg.SocketPath),
			mlog.String("network", dockerCfg.Network),
			mlog.String("runner_image", dockerCfg.RunnerImage),
		)
		return prov
	case model.AgentProvisionerK8s:
		k8sCfg := agents.K8sProvisionerConfigFromModel(cfg.HarnessSettings, siteURL, ch.srv.Log())
		prov, err := agents.NewK8sProvisioner(k8sCfg)
		if err != nil {
			ch.srv.Log().Error("Failed to initialize Kubernetes agent harness provisioner; failing closed",
				mlog.String("namespace", k8sCfg.Namespace),
				mlog.Err(err),
			)
			return agents.NewUnavailableK8sProvisioner(err)
		}
		ch.srv.Log().Info("Initialized Kubernetes agent harness provisioner",
			mlog.String("namespace", k8sCfg.Namespace),
			mlog.String("runtime_class", k8sCfg.RuntimeClassName),
		)
		return prov
	default:
		return agents.NewBYOProvisioner()
	}
}

func (ch *Channels) newAgentHarnessOrchestrator() *agents.Orchestrator {
	orch, _ := ch.newAgentHarnessOrchestratorWithRouter()
	return orch
}

func (ch *Channels) newAgentHarnessOrchestratorWithRouter() (*agents.Orchestrator, *agents.ClusterRunnerRouter) {
	nodeID := ""
	var runnerRouter *agents.ClusterRunnerRouter
	if ch.srv != nil && ch.srv.Platform() != nil {
		ps := ch.srv.Platform()
		nodeID = ps.NodeID()
		if cluster := ps.Cluster(); cluster != nil {
			runnerRouter = agents.NewClusterRunnerRouter(agents.ClusterRunnerRouterConfig{
				Transport: cluster,
				KeyFn: func() []byte {
					key := ps.AsymmetricSigningKey()
					if key == nil || key.D == nil {
						return nil
					}
					sum := sha256.Sum256(key.D.Bytes())
					return sum[:]
				},
				ClusterNameFn: func() string {
					if cfg := ps.Config(); cfg != nil {
						return model.SafeDereference(cfg.ClusterSettings.ClusterName)
					}
					return ""
				},
				Logger: ch.srv.Log(),
			})
		}
	}
	tsVerifier := agents.NewLocalAPITailscaleVerifier(agents.LocalAPITailscaleConfig{
		SocketPathFunc: func() string {
			if ch.cfgSvc == nil {
				return ""
			}
			cfg := ch.cfgSvc.Config()
			if cfg == nil || cfg.HarnessSettings.Tailscale == nil {
				return ""
			}
			return model.SafeDereference(cfg.HarnessSettings.Tailscale.LocalAPISocketPath)
		},
		HostnamePrefix: func() string {
			if ch.cfgSvc == nil {
				return ""
			}
			cfg := ch.cfgSvc.Config()
			if cfg == nil || cfg.HarnessSettings.Tailscale == nil {
				return ""
			}
			return model.SafeDereference(cfg.HarnessSettings.Tailscale.HostnamePrefix)
		},
		AllowedTags: func() []string {
			if ch.cfgSvc == nil {
				return nil
			}
			cfg := ch.cfgSvc.Config()
			if cfg == nil || cfg.HarnessSettings.Tailscale == nil {
				return nil
			}
			return cfg.HarnessSettings.Tailscale.AllowedTags
		},
	})
	var runnerRouterIFace agents.RunnerCommandRouter
	var providerAuthRouterIFace agents.ProviderAuthCommandRouter
	if runnerRouter != nil {
		runnerRouterIFace = runnerRouter
		providerAuthRouterIFace = runnerRouter
	}
	orch := agents.NewOrchestrator(agents.OrchestratorConfig{
		Store:              ch.srv.Store().AgentHarness(),
		SystemStore:        ch.srv.Store().System(),
		Host:               &harnessAppHost{ch: ch},
		Provisioner:        ch.newAgentHarnessProvisioner(),
		TailscaleVerifier:  tsVerifier,
		RunnerRouter:       runnerRouterIFace,
		ProviderAuthRouter: providerAuthRouterIFace,
		NodeID:             nodeID,
		// The periodic stale-owner sweep takes a cluster.Mutex so at most one pod runs it at a time.
		SweepMutexAPI: serverMutexAPI{a: New(ServerConnector(ch))},
	})
	if runnerRouter != nil {
		runnerRouter.BindLocalHandler(orch)
	}
	return orch, runnerRouter
}

func (ch *Channels) newAgentHarnessMCPServer() *agents.MCPServer {
	if ch.agentHarness == nil || ch.srv == nil || ch.srv.Store() == nil {
		return nil
	}
	srv := agents.NewMCPServer(agents.MCPServerConfig{
		Store:     ch.srv.Store().AgentHarness(),
		Signer:    ch.agentHarness.TokenSigner(),
		Host:      &harnessAppHost{ch: ch},
		Schedules: ch.agentHarness,
		Logger:    ch.srv.Log(),
	})
	srv.SetSecretRequestManager(ch.agentHarness.SecretRequests())
	srv.SetSecretApplier(ch.agentHarness)
	ch.agentHarness.SetOnRunUntracked(func(runID string) {
		srv.ClearRunCounters(runID)
		ch.agentHarness.SecretRequests().CancelRunRequests(runID)
	})
	return srv
}

func (ch *Channels) newAgentHarnessIdleReaper() *agents.IdleReaper {
	if ch.agentHarness == nil || ch.srv == nil || ch.srv.Store() == nil {
		return nil
	}
	return agents.NewIdleReaper(agents.IdleReaperConfig{
		Store: ch.srv.Store().AgentHarness(),
		SuspendEnvFn: func(rctx request.CTX, env *model.AgentEnvironment) error {
			return ch.agentHarness.SuspendEnvironmentByID(rctx, env.Id, env.LastActivityAt, false)
		},
		IsEnabled: func() bool {
			if ch.cfgSvc == nil {
				return false
			}
			cfg := ch.cfgSvc.Config()
			if cfg == nil || !model.SafeDereference(cfg.HarnessSettings.Enable) {
				return false
			}
			mode := resolveActiveProvisionerMode(cfg)
			switch mode {
			case model.AgentProvisionerK8s:
				// Leaderless: Kubernetes resources are shared across all pods; SuspendEnvironmentByID
				// coordinates atomically via ClaimIdleEnvironmentForSuspend in PostgreSQL.
				return true
			case model.AgentProvisionerDocker:
				// Local Docker daemons are node-scoped; keep leader-only reaping so a non-leader
				// never claims and marks suspended a container running on another host's daemon.
				// The Docker provisioner is single-host and Bettermost HA is Kubernetes-only, so this
				// intentionally stays leader-gated (IsLeader is true on a non-clustered server) (S31).
				return ch.srv.Platform().IsLeader()
			default:
				return false
			}
		},
		Logger:   ch.srv.Log(),
		Interval: agents.DefaultIdleReaperInterval,
	})
}

func (ch *Channels) newAgentHarnessScheduler() *agents.Scheduler {
	if ch.agentHarness == nil || ch.srv == nil || ch.srv.Store() == nil {
		return nil
	}
	return agents.NewScheduler(agents.SchedulerConfig{
		Store: ch.srv.Store().AgentHarness(),
		ExecuteFn: func(rctx request.CTX, schedule *model.AgentSchedule) (*model.AgentRun, error) {
			return ch.agentHarness.ExecuteSchedule(rctx, schedule)
		},
		IsEnabled: func() bool {
			if ch.cfgSvc == nil {
				return false
			}
			cfg := ch.cfgSvc.Config()
			return cfg != nil && model.SafeDereference(cfg.HarnessSettings.Enable)
		},
		Logger:   ch.srv.Log(),
		Interval: agents.DefaultSchedulerInterval,
	})
}

func (ch *Channels) AgentHarness() *agents.Orchestrator {
	return ch.agentHarness
}

func (ch *Channels) AgentHarnessMCP() *agents.MCPServer {
	return ch.agentHarnessMCP
}

func (a *App) AgentHarness() *agents.Orchestrator {
	return a.ch.agentHarness
}

func (a *App) AgentHarnessMCP() *agents.MCPServer {
	return a.ch.agentHarnessMCP
}

// GetUserAgentHarnessAccessOverride returns the authoritative local admin-managed override
// ("inherit", "enabled", or "disabled") stored in the Systems table for userID.
func (a *App) GetUserAgentHarnessAccessOverride(rctx request.CTX, userID string) (string, *model.AppError) {
	if userID == "" {
		return model.UserAgentHarnessAccessInherit, nil
	}
	masterCtx := store.RequestContextWithMaster(rctx)
	row, err := a.Srv().Store().System().GetByNameWithContext(masterCtx, model.SystemKeyAgentHarnessAccessPrefix+userID)
	if err != nil {
		var nf *store.ErrNotFound
		if errors.As(err, &nf) {
			return model.UserAgentHarnessAccessInherit, nil
		}
		return "", model.NewAppError("GetUserAgentHarnessAccessOverride", "api.agent_harness.internal.app_error", nil, err.Error(), http.StatusInternalServerError)
	}
	if row == nil {
		return model.UserAgentHarnessAccessInherit, nil
	}
	return model.NormalizeUserAgentHarnessAccess(row.Value), nil
}

// ListUserAgentHarnessAccessOverrides returns all authoritative per-user overrides stored in Systems.
func (a *App) ListUserAgentHarnessAccessOverrides(rctx request.CTX) (map[string]string, *model.AppError) {
	masterCtx := store.RequestContextWithMaster(rctx)
	allSys, err := a.Srv().Store().System().GetWithContext(masterCtx)
	if err != nil {
		return nil, model.NewAppError("ListUserAgentHarnessAccessOverrides", "api.agent_harness.internal.app_error", nil, err.Error(), http.StatusInternalServerError)
	}
	out := make(map[string]string)
	for k, v := range allSys {
		if !strings.HasPrefix(k, model.SystemKeyAgentHarnessAccessPrefix) {
			continue
		}
		uid := strings.TrimPrefix(k, model.SystemKeyAgentHarnessAccessPrefix)
		if uid == "" {
			continue
		}
		norm := model.NormalizeUserAgentHarnessAccess(v)
		if norm == model.UserAgentHarnessAccessEnabled || norm == model.UserAgentHarnessAccessDisabled {
			out[uid] = norm
		}
	}
	return out, nil
}

// ApplyUserAgentHarnessAccessToSelfProfile projects the authoritative local override
// ("inherit", "enabled", or "disabled") onto an in-memory self user DTO (for /users/me
// and self-only user_updated WebSocket events). Always setting the canonical value lets
// web and mobile clients unambiguously distinguish authoritative self payloads from bulk
// profile responses (including admin profile lists that retain notify_props).
// It never writes to Users.Props in the database.
func (a *App) ApplyUserAgentHarnessAccessToSelfProfile(user *model.User, rawOverride string) {
	if user == nil {
		return
	}
	norm := model.NormalizeUserAgentHarnessAccess(rawOverride)
	cloned := make(model.StringMap, len(user.Props)+1)
	for k, v := range user.Props {
		if k != model.UserPropsKeyAgentHarnessAccess {
			cloned[k] = v
		}
	}
	cloned[model.UserPropsKeyAgentHarnessAccess] = norm
	user.Props = cloned
}

// DecorateSelfUserWithAgentHarnessAccess attaches the authoritative local override to a self user DTO.
// If the Systems store read fails, the projection is omitted (rather than defaulting to "inherit")
// so connected clients preserve their last known override instead of treating a transient error as a reset.
func (a *App) DecorateSelfUserWithAgentHarnessAccess(rctx request.CTX, user *model.User) {
	if user == nil || user.Id == "" {
		return
	}
	if user.IsBot || user.DeleteAt != 0 {
		stripProtectedUserProps(user)
		return
	}
	override, err := a.GetUserAgentHarnessAccessOverride(rctx, user.Id)
	if err != nil {
		a.Log().Warn("Failed to read user AI Agents access override; omitting projection from self profile",
			mlog.String("user_id", user.Id),
			mlog.Err(err),
		)
		stripProtectedUserProps(user)
		return
	}
	a.ApplyUserAgentHarnessAccessToSelfProfile(user, override)
}

// IsUserAgentHarnessEnabled reports whether userID is permitted to use the native AI agent harness
// under the current server configuration and authoritative local per-user admin override.
func (a *App) IsUserAgentHarnessEnabled(rctx request.CTX, userID string) bool {
	if !model.SafeDereference(a.Config().HarnessSettings.Enable) || userID == "" {
		return false
	}
	user, err := a.GetUser(rctx, userID)
	if err != nil || user == nil {
		return false
	}
	override, ovErr := a.GetUserAgentHarnessAccessOverride(rctx, userID)
	if ovErr != nil {
		return false
	}
	return model.ResolveAgentHarnessAccess(a.Config(), user, override)
}

// SetUserAgentHarnessAccess atomically updates a user's authoritative per-user AI Agents access override
// ("inherit", "enabled", or "disabled") in the Systems table, sends a targeted self-only user_updated
// WebSocket event so connected clients react immediately, and best-effort suspends any EXISTING running
// agent environment when access becomes disabled (without ever provisioning a new environment).
func (a *App) SetUserAgentHarnessAccess(rctx request.CTX, userID, rawAccess string) (*model.User, string, bool, *model.AppError) {
	normalized := strings.ToLower(strings.TrimSpace(rawAccess))
	switch normalized {
	case "", model.UserAgentHarnessAccessInherit:
		normalized = model.UserAgentHarnessAccessInherit
	case model.UserAgentHarnessAccessEnabled, model.UserAgentHarnessAccessDisabled:
	default:
		return nil, "", false, model.NewAppError("SetUserAgentHarnessAccess", "api.agent_harness.invalid_input.app_error", nil, "access must be one of inherit, enabled, or disabled", http.StatusBadRequest)
	}

	user, appErr := a.GetUser(rctx, userID)
	if appErr != nil {
		return nil, "", false, appErr
	}
	if user.IsBot || user.DeleteAt != 0 {
		return nil, "", false, model.NewAppError("SetUserAgentHarnessAccess", "api.agent_harness.invalid_input.app_error", nil, "cannot configure AI Agents access for bot or deactivated users", http.StatusBadRequest)
	}

	sysKey := model.SystemKeyAgentHarnessAccessPrefix + user.Id
	if normalized == model.UserAgentHarnessAccessInherit {
		if _, err := a.Srv().Store().System().PermanentDeleteByName(sysKey); err != nil {
			return nil, "", false, model.NewAppError("SetUserAgentHarnessAccess", "api.agent_harness.internal.app_error", nil, err.Error(), http.StatusInternalServerError)
		}
	} else {
		if err := a.Srv().Store().System().SaveOrUpdate(&model.System{
			Name:  sysKey,
			Value: normalized,
		}); err != nil {
			return nil, "", false, model.NewAppError("SetUserAgentHarnessAccess", "api.agent_harness.internal.app_error", nil, err.Error(), http.StatusInternalServerError)
		}
	}

	// Notify the target user's own connected sessions immediately without leaking the override to peers.
	selfCopy := user.DeepCopy()
	selfCopy.Sanitize(nil)
	a.ApplyUserAgentHarnessAccessToSelfProfile(selfCopy, normalized)
	selfEvent := model.NewWebSocketEvent(model.WebsocketEventUserUpdated, "", "", selfCopy.Id, nil, "")
	selfEvent.Add("user", selfCopy)
	a.Publish(selfEvent)

	effective := model.ResolveAgentHarnessAccess(a.Config(), user, normalized)
	if !effective {
		targetUID := user.Id
		if a.AgentHarness() != nil {
			orch := a.AgentHarness()
			a.Srv().Go(func() {
				if suspErr := orch.SuspendExistingEnvironmentIfDisallowed(request.EmptyContext(a.Log()), targetUID); suspErr != nil {
					a.Log().Warn("Failed to suspend existing agent environment after revoking user access",
						mlog.String("user_id", targetUID),
						mlog.Err(suspErr),
					)
				}
			})
		}
		if cluster := a.Srv().Platform().Cluster(); cluster != nil {
			cluster.SendClusterMessage(&model.ClusterMessage{
				Event:            clusterEventAgentHarnessEnforceUserAccess,
				SendType:         model.ClusterSendReliable,
				WaitForAllToSend: false,
				Data:             []byte(targetUID),
			})
		}
	}

	return user, normalized, effective, nil
}

func (ch *Channels) clusterEnforceAgentHarnessUserAccessHandler(msg *model.ClusterMessage) {
	if ch == nil || ch.agentHarness == nil || msg == nil {
		return
	}
	targetUID := strings.TrimSpace(string(msg.Data))
	if !model.IsValidId(targetUID) {
		return
	}
	orch := ch.agentHarness
	ch.srv.Go(func() {
		if suspErr := orch.SuspendExistingEnvironmentIfDisallowed(request.EmptyContext(ch.srv.Log()), targetUID); suspErr != nil {
			ch.srv.Log().Warn("Failed to enforce cluster user access revocation for agent environment",
				mlog.String("user_id", targetUID),
				mlog.Err(suspErr),
			)
		}
	})
}

// SetNativeAgentsPluginHandler registers the fallback HTTP handler serving /plugins/mattermost-ai/...
// when HarnessSettings.Enable is true and the legacy mattermost-ai plugin is not active.
func (ch *Channels) SetNativeAgentsPluginHandler(h http.Handler) {
	ch.nativeAgentsPluginHandler = h
}

func (a *App) agentHarnessSystemBotUserID() string {
	// Resolve the persisted system agent bot ID regardless of whether HarnessSettings.Enable
	// is currently toggled on, so historical private agent DM threads remain excluded from
	// human Global Threads and unread totals even if the harness is disabled.
	sysRow, err := a.Srv().Store().System().GetByName(agentHarnessSystemBotIDKey)
	if err != nil || sysRow == nil {
		return ""
	}
	return sysRow.Value
}

// isAgentHarnessPrivateDMChannel reports whether channel is a 1:1 DM with the system agent bot
// used to anchor private Agent Center threads (kept separate from human Global Threads).
func (a *App) isAgentHarnessPrivateDMChannel(channel *model.Channel) bool {
	if channel == nil || channel.Type != model.ChannelTypeDirect {
		return false
	}
	botUserID := a.agentHarnessSystemBotUserID()
	if botUserID == "" {
		return false
	}
	u1, u2, ok := strings.Cut(channel.Name, "__")
	if !ok {
		return false
	}
	return u1 == botUserID || u2 == botUserID
}

// agentHarnessPrivateDMChannelID returns the channel ID of userID's private DM with the system
// agent bot, or "" if agent harness is disabled or no such DM channel exists yet.
func (a *App) agentHarnessPrivateDMChannelID(userID string) string {
	if userID == "" {
		return ""
	}
	botUserID := a.agentHarnessSystemBotUserID()
	if botUserID == "" || botUserID == userID {
		return ""
	}
	dmName := model.GetDMNameFromIds(userID, botUserID)
	ch, err := a.Srv().Store().Channel().GetByName("", dmName, true)
	if err != nil || ch == nil {
		return ""
	}
	return ch.Id
}
