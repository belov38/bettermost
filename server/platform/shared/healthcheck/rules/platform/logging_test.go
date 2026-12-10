// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"testing"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/platform/shared/healthcheck"
)

func consoleLevel(level *string) func(*model.Config) {
	return func(cfg *model.Config) {
		cfg.LogSettings.ConsoleLevel = level
	}
}

func TestLogDebugProd(t *testing.T) {
	t.Parallel()

	debugFiring := func(level string) want {
		return firing("health.rule.log_debug_prod.message", map[string]string{"level": level})
	}

	testCases := []struct {
		name     string
		snapshot *healthcheck.Snapshot
		want     want
	}{
		{"config section absent", &healthcheck.Snapshot{}, configUnknown},
		{"defaults", configSnapshot(nil), resolved},
		{"console level debug", configSnapshot(consoleLevel(new("debug"))), debugFiring("debug")},
		{"console level trace", configSnapshot(consoleLevel(new("trace"))), debugFiring("trace")},
		{"console level INFO", configSnapshot(consoleLevel(new("INFO"))), resolved},
		{"console off still keeps the level in memory", configSnapshot(func(cfg *model.Config) {
			cfg.LogSettings.EnableConsole = new(false)
			cfg.LogSettings.ConsoleLevel = new("DEBUG")
		}), debugFiring("DEBUG")},
		{"console level unreadable", configSnapshot(consoleLevel(nil)), configUnknown},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			assertResult(t, tc.want, logDebugProd.Eval(tc.snapshot))
		})
	}
}

func TestLogWebhookPayloads(t *testing.T) {
	t.Parallel()

	webhookDebugging := func(enabled *bool) func(*model.Config) {
		return func(cfg *model.Config) {
			cfg.LogSettings.EnableWebhookDebugging = enabled
		}
	}

	testCases := []struct {
		name     string
		snapshot *healthcheck.Snapshot
		want     want
	}{
		{"config section absent", &healthcheck.Snapshot{}, configUnknown},
		{"defaults", configSnapshot(nil), resolved},
		{"webhook debugging off", configSnapshot(webhookDebugging(new(false))), resolved},
		{"webhook debugging on", configSnapshot(webhookDebugging(new(true))), firing("health.rule.log_webhook_payloads.message", nil)},
		{"webhook debugging flag unreadable", configSnapshot(webhookDebugging(nil)), configUnknown},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			assertResult(t, tc.want, logWebhookPayloads.Eval(tc.snapshot))
		})
	}
}

func TestMetricsOff(t *testing.T) {
	t.Parallel()

	licensedFor := func(metrics *bool) *healthcheck.NodeSnapshot {
		return leaderNode(func(diag *model.SupportPacketDiagnostics) {
			diag.License.SkuShortName = model.LicenseShortSkuEnterprise
			diag.License.Features = &model.Features{Metrics: metrics}
		})
	}
	licenseUnknown := want{state: healthcheck.StateUnknown, messageID: healthcheck.ReasonLicenseUnavailable}
	metricsOn := func(cfg *model.Config) {
		cfg.MetricsSettings.Enable = new(true)
	}

	testCases := []struct {
		name     string
		snapshot *healthcheck.Snapshot
		want     want
	}{
		{"license unavailable", configSnapshot(nil), licenseUnknown},
		{"metrics feature not recorded runs the rule", configSnapshot(nil, licensedFor(nil)), firing("health.rule.metrics_off.message", nil)},
		{"not licensed for metrics", configSnapshot(nil, licensedFor(new(false))), resolved},
		{"licensed with metrics off", configSnapshot(nil, licensedFor(new(true))), firing("health.rule.metrics_off.message", nil)},
		{"licensed with metrics on", configSnapshot(metricsOn, licensedFor(new(true))), resolved},
		{"licensed with metrics flag unreadable", configSnapshot(func(cfg *model.Config) { cfg.MetricsSettings.Enable = nil }, licensedFor(new(true))), configUnknown},
		{"licensed with config section absent", healthcheck.NewSnapshot([]*healthcheck.NodeSnapshot{licensedFor(new(true))}), configUnknown},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			assertResult(t, tc.want, metricsOff.Eval(tc.snapshot))
		})
	}
}
