// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

// BridgeAdapter exposes the native AI agent harness subsystem through the
// AgentsBridge contract (Status, GetAgents, GetServices).
type BridgeAdapter struct {
	orch *Orchestrator
}

func NewBridgeAdapter(orch *Orchestrator) *BridgeAdapter {
	return &BridgeAdapter{orch: orch}
}

func (b *BridgeAdapter) IsEnabled() bool {
	return b != nil && b.orch != nil && b.orch.isEnabled()
}

func (b *BridgeAdapter) Status(rctx request.CTX) (bool, string) {
	if !b.IsEnabled() {
		return false, "app.agents.bridge.not_available.plugin_not_active"
	}
	if rctx != nil && rctx.Session() != nil && rctx.Session().UserId != "" {
		if !b.orch.isUserAllowed(rctx, rctx.Session().UserId) {
			return false, "api.agent_harness.user_access_disabled.app_error"
		}
	}
	return true, ""
}

func (b *BridgeAdapter) GetAgents(rctx request.CTX, userID string) ([]model.BridgeAgentInfo, error) {
	if !b.IsEnabled() {
		return []model.BridgeAgentInfo{}, nil
	}
	if userID != "" && !b.orch.isUserAllowed(rctx, userID) {
		return []model.BridgeAgentInfo{}, nil
	}
	bot, err := b.orch.EnsureSystemAgentBot(rctx)
	if err != nil {
		return nil, err
	}
	return []model.BridgeAgentInfo{
		{
			ID:          bot.UserId,
			DisplayName: bot.DisplayName,
			Username:    bot.Username,
			ServiceID:   "harness",
			ServiceType: string(b.orch.defaultDriver()),
			IsDefault:   true,
		},
	}, nil
}

func (b *BridgeAdapter) GetServices(rctx request.CTX, userID string) ([]model.BridgeServiceInfo, error) {
	if !b.IsEnabled() {
		return []model.BridgeServiceInfo{}, nil
	}
	if userID != "" && !b.orch.isUserAllowed(rctx, userID) {
		return []model.BridgeServiceInfo{}, nil
	}
	if userID != "" {
		providers, err := b.orch.ListProviders(rctx, userID)
		if err == nil && len(providers) > 0 {
			out := make([]model.BridgeServiceInfo, 0, len(providers))
			for _, p := range providers {
				if !p.Enabled {
					continue
				}
				name := p.DisplayName
				if name == "" {
					name = string(p.DriverKind)
				}
				out = append(out, model.BridgeServiceInfo{
					ID:   p.Id,
					Name: name,
					Type: string(p.DriverKind),
				})
			}
			return out, nil
		}
	}
	return []model.BridgeServiceInfo{
		{
			ID:   "harness",
			Name: "Bettermost Native Agent Harness",
			Type: string(b.orch.defaultDriver()),
		},
	}, nil
}
