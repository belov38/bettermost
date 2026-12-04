// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	agentHarnessSystemBotIDKey = "agent_harness_system_bot_id"
	agentHarnessSystemBotOwner = "bettermost-agent-harness"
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
	// Mark rctx so App.CreatePost skips the async HandleUserPost hook for posts already managed by Orchestrator.
	saved, _, appErr := a.CreatePost(withSkipHarnessPostHook(rctx), post, channel, model.CreatePostFlags{TriggerWebhooks: false})
	if appErr != nil {
		return nil, appErr
	}
	return saved, nil
}

func (h *harnessAppHost) GetPost(rctx request.CTX, postID string) (*model.Post, error) {
	p, appErr := h.app().GetSinglePost(rctx, postID, false)
	if appErr != nil {
		return nil, appErr
	}
	return p, nil
}

func (h *harnessAppHost) UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, _ bool) error {
	a := h.app()
	existing, appErr := a.GetSinglePost(rctx, postID, false)
	if appErr != nil {
		return appErr
	}
	updated := existing.Clone()
	// Never overwrite a non-empty persisted response with an empty string (e.g. on replay after stream eviction).
	if message != "" || existing.Message == "" {
		updated.Message = message
	}
	for k, v := range props {
		updated.AddProp(k, v)
	}
	_, _, appErr = a.UpdatePost(rctx, updated, nil)
	if appErr != nil {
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
	if hasPerm, _ := a.HasPermissionToChannel(rctx, ownerUserID, rootPost.ChannelId, model.PermissionReadChannel); !hasPerm {
		return nil, agents.ErrMCPForbidden
	}

	opts := model.GetPostsOptions{
		PerPage: limit,
	}
	postList, appErr := a.GetPostThread(rctx, rootPostID, opts, ownerUserID)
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

func (h *harnessAppHost) GetChannelMessagesForUser(rctx request.CTX, ownerUserID, channelID string, limit int) ([]agents.MCPPostSummary, error) {
	a := h.app()
	if hasPerm, _ := a.HasPermissionToChannel(rctx, ownerUserID, channelID, model.PermissionReadChannel); !hasPerm {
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

func (h *harnessAppHost) GetUserProfile(rctx request.CTX, userID, username string) (*agents.MCPUserProfile, error) {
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
	return &agents.MCPUserProfile{
		ID:        user.Id,
		Username:  user.Username,
		FirstName: user.FirstName,
		LastName:  user.LastName,
		Nickname:  user.Nickname,
		Position:  user.Position,
		IsBot:     user.IsBot,
	}, nil
}

func (h *harnessAppHost) PostThreadReply(rctx request.CTX, botUserID, channelID, rootPostID, message string, fileIDs []string) (*agents.MCPPostSummary, error) {
	a := h.app()
	validatedFiles := make([]string, 0, len(fileIDs))
	for _, rawFID := range fileIDs {
		fid := strings.TrimSpace(rawFID)
		if fid == "" {
			continue
		}
		fi, appErr := a.GetFileInfo(rctx, fid)
		if appErr != nil || fi == nil {
			return nil, agents.ErrMCPForbidden
		}
		if fi.DeleteAt != 0 || fi.ChannelId != channelID || (fi.PostId != "" && fi.PostId != rootPostID) {
			return nil, agents.ErrMCPForbidden
		}
		validatedFiles = append(validatedFiles, fi.Id)
	}

	post, err := h.CreatePost(rctx, &model.Post{
		UserId:    botUserID,
		ChannelId: channelID,
		RootId:    rootPostID,
		Message:   message,
		FileIds:   validatedFiles,
	})
	if err != nil {
		return nil, err
	}
	summary := mcpSummaryFromPost(post)
	return &summary, nil
}

var (
	_ agents.AppHost = (*harnessAppHost)(nil)
	_ agents.MCPHost = (*harnessAppHost)(nil)
)

func (ch *Channels) newAgentHarnessProvisioner() agents.EnvironmentProvisioner {
	var cfg *model.Config
	if ch.cfgSvc != nil {
		cfg = ch.cfgSvc.Config()
	}
	if cfg != nil && cfg.HarnessSettings.K8s != nil && model.SafeDereference(cfg.HarnessSettings.K8s.Enable) {
		siteURL := model.SafeDereference(cfg.ServiceSettings.SiteURL)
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
	}
	return agents.NewBYOProvisioner()
}

func (ch *Channels) newAgentHarnessOrchestrator() *agents.Orchestrator {
	nodeID := "local"
	if ch.srv != nil && ch.srv.Platform() != nil {
		if id := ch.srv.Platform().GetClusterId(); id != "" {
			nodeID = id
		}
	}
	tsVerifier := agents.NewLocalAPITailscaleVerifier(agents.LocalAPITailscaleConfig{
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
	})
	return agents.NewOrchestrator(agents.OrchestratorConfig{
		Store:             ch.srv.Store().AgentHarness(),
		SystemStore:       ch.srv.Store().System(),
		Host:              &harnessAppHost{ch: ch},
		Provisioner:       ch.newAgentHarnessProvisioner(),
		TailscaleVerifier: tsVerifier,
		NodeID:            nodeID,
	})
}

func (ch *Channels) newAgentHarnessMCPServer() *agents.MCPServer {
	if ch.agentHarness == nil || ch.srv == nil || ch.srv.Store() == nil {
		return nil
	}
	return agents.NewMCPServer(agents.MCPServerConfig{
		Store:  ch.srv.Store().AgentHarness(),
		Signer: ch.agentHarness.TokenSigner(),
		Host:   &harnessAppHost{ch: ch},
		Logger: ch.srv.Log(),
	})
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
			if cfg.HarnessSettings.K8s == nil || !model.SafeDereference(cfg.HarnessSettings.K8s.Enable) {
				return false
			}
			if ch.srv != nil && ch.srv.Platform() != nil && !ch.srv.Platform().IsLeader() {
				return false
			}
			return true
		},
		Logger:   ch.srv.Log(),
		Interval: agents.DefaultIdleReaperInterval,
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

// SetNativeAgentsPluginHandler registers the fallback HTTP handler serving /plugins/mattermost-ai/...
// when HarnessSettings.Enable is true and the legacy mattermost-ai plugin is not active.
func (ch *Channels) SetNativeAgentsPluginHandler(h http.Handler) {
	ch.nativeAgentsPluginHandler = h
}
