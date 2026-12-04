// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"net/http"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
)

type harnessAppHost struct {
	ch *Channels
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

func (h *harnessAppHost) EnsureSystemAgentBot(rctx request.CTX, username, displayName string) (*model.Bot, error) {
	a := h.app()
	bot, appErr := a.GetOrCreateSystemOwnedBot(rctx, username, displayName)
	if appErr != nil {
		return nil, appErr
	}
	if !bot.IsAgent {
		bot.IsAgent = true
		updated, err := a.Srv().Store().Bot().Update(bot)
		if err != nil {
			return nil, err
		}
		bot = updated
	}
	return bot, nil
}

func (h *harnessAppHost) GetOrCreateDirectChannel(rctx request.CTX, userID, botUserID string) (*model.Channel, error) {
	ch, appErr := h.app().GetOrCreateDirectChannel(rctx, userID, botUserID)
	if appErr != nil {
		return nil, appErr
	}
	return ch, nil
}

func (h *harnessAppHost) CreatePost(rctx request.CTX, post *model.Post) (*model.Post, error) {
	a := h.app()
	channel, appErr := a.GetChannel(rctx, post.ChannelId)
	if appErr != nil {
		return nil, appErr
	}
	saved, _, appErr := a.CreatePost(rctx, post, channel, model.CreatePostFlags{TriggerWebhooks: false})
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
	updated.Message = message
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

var _ agents.AppHost = (*harnessAppHost)(nil)

func (ch *Channels) newAgentHarnessOrchestrator() *agents.Orchestrator {
	nodeID := "local"
	if ch.srv != nil && ch.srv.Platform() != nil {
		if id := ch.srv.Platform().GetClusterId(); id != "" {
			nodeID = id
		}
	}
	return agents.NewOrchestrator(agents.OrchestratorConfig{
		Store:       ch.srv.Store().AgentHarness(),
		Host:        &harnessAppHost{ch: ch},
		Provisioner: agents.NewBYOProvisioner(),
		NodeID:      nodeID,
	})
}

func (ch *Channels) AgentHarness() *agents.Orchestrator {
	return ch.agentHarness
}

func (a *App) AgentHarness() *agents.Orchestrator {
	return a.ch.agentHarness
}

// SetNativeAgentsPluginHandler registers the fallback HTTP handler serving /plugins/mattermost-ai/...
// when HarnessSettings.Enable is true and the legacy mattermost-ai plugin is not active.
func (ch *Channels) SetNativeAgentsPluginHandler(h http.Handler) {
	ch.nativeAgentsPluginHandler = h
}
