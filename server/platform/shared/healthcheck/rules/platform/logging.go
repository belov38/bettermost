// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"strings"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/platform/shared/healthcheck"
)

func init() {
	healthcheck.Register(logDebugProd, logWebhookPayloads, metricsOff)
}

const loggingConsolePath = "/admin_console/environment/logging"

var logDebugProd = healthcheck.Rule{
	Code:          "LOG_DEBUG_PROD",
	Area:          model.AreaPlatform,
	Severity:      healthcheck.SeverityInfo,
	TitleID:       healthcheck.TranslationId("health.rule.log_debug_prod.title"),
	RemediationID: healthcheck.TranslationId("health.rule.log_debug_prod.remediation"),
	ConsolePath:   loggingConsolePath,
	Surface:       healthcheck.SurfaceInternal,
	Volatility:    healthcheck.VolatilityStable,
	Subject:       "LogSettings.ConsoleLevel",
	Eval:          healthcheck.Single(evalLogDebugProd),
}

var logWebhookPayloads = healthcheck.Rule{
	Code:          "LOG_WEBHOOK_PAYLOADS",
	Area:          model.AreaPlatform,
	Severity:      healthcheck.SeverityWarning,
	TitleID:       healthcheck.TranslationId("health.rule.log_webhook_payloads.title"),
	RemediationID: healthcheck.TranslationId("health.rule.log_webhook_payloads.remediation"),
	ConsolePath:   loggingConsolePath,
	Surface:       healthcheck.SurfaceProduct,
	Volatility:    healthcheck.VolatilityStable,
	Subject:       "LogSettings.EnableWebhookDebugging",
	Eval:          healthcheck.Single(evalLogWebhookPayloads),
}

var metricsOff = healthcheck.Rule{
	Code:          "METRICS_OFF",
	Area:          model.AreaPlatform,
	Severity:      healthcheck.SeverityInfo,
	TitleID:       healthcheck.TranslationId("health.rule.metrics_off.title"),
	RemediationID: healthcheck.TranslationId("health.rule.metrics_off.remediation"),
	ConsolePath:   "/admin_console/environment/performance_monitoring",
	Surface:       healthcheck.SurfaceProduct,
	Volatility:    healthcheck.VolatilityStable,
	Subject:       "MetricsSettings.Enable",
	Eval:          healthcheck.Licensed(healthcheck.FeatureMetrics, healthcheck.Single(evalMetricsOff)),
}

func evalLogWebhookPayloads(s *healthcheck.Snapshot) healthcheck.Result {
	enabled, ok := s.ConfigBool(func(cfg *model.Config) *bool { return cfg.LogSettings.EnableWebhookDebugging })
	switch {
	case !ok:
		return healthcheck.Unknown(healthcheck.ReasonConfigUnavailable)
	case enabled:
		return healthcheck.Firing(healthcheck.TranslationId("health.rule.log_webhook_payloads.message"))
	default:
		return healthcheck.Resolved()
	}
}

func evalLogDebugProd(s *healthcheck.Snapshot) healthcheck.Result {
	// The level applies to stdout and to the lines kept in memory, even with the console off
	level, ok := s.ConfigString(func(cfg *model.Config) *string { return cfg.LogSettings.ConsoleLevel })
	switch {
	case !ok:
		return healthcheck.Unknown(healthcheck.ReasonConfigUnavailable)
	case strings.EqualFold(level, "debug"), strings.EqualFold(level, "trace"):
		return healthcheck.Firing(healthcheck.TranslationId("health.rule.log_debug_prod.message")).WithDetail("level", level)
	default:
		return healthcheck.Resolved()
	}
}

func evalMetricsOff(s *healthcheck.Snapshot) healthcheck.Result {
	enabled, ok := s.ConfigBool(func(cfg *model.Config) *bool { return cfg.MetricsSettings.Enable })
	switch {
	case !ok:
		return healthcheck.Unknown(healthcheck.ReasonConfigUnavailable)
	case !enabled:
		return healthcheck.Firing(healthcheck.TranslationId("health.rule.metrics_off.message"))
	default:
		return healthcheck.Resolved()
	}
}
