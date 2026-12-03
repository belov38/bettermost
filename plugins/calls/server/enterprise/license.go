// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

// Package enterprise decides which Calls features are enabled.
//
// Bettermost replaces upstream's Source Available implementation with this one:
// every feature is available on every server, with no license required.
package enterprise

import "github.com/mattermost/mattermost/server/public/model"

type LicensePluginAPI interface {
	GetLicense() *model.License
	GetConfig() *model.Config
}

type LicenseChecker struct {
	api LicensePluginAPI
}

func NewLicenseChecker(api LicensePluginAPI) *LicenseChecker {
	return &LicenseChecker{api: api}
}

func (e *LicenseChecker) RecordingsAllowed() bool     { return true }
func (e *LicenseChecker) TranscriptionsAllowed() bool { return true }
func (e *LicenseChecker) SIPOutboundAllowed() bool    { return true }
func (e *LicenseChecker) HostControlsAllowed() bool   { return true }
func (e *LicenseChecker) GroupCallsAllowed() bool     { return true }
