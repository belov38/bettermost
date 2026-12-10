// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

const (
	ServerQRModeLanding = "landing"
	ServerQRModeApp     = "app"

	ServerQRFormatPNG = "png"
	ServerQRFormatSVG = "svg"
)

func parseServerQRSiteURL(siteURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(siteURL)
	if trimmed == "" {
		return nil, errors.New("site URL is empty")
	}

	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, err
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("unsupported site URL scheme %q", parsed.Scheme)
	}
	if parsed.Host == "" {
		return nil, errors.New("site URL has no host")
	}
	if parsed.User != nil {
		return nil, errors.New("site URL must not include userinfo")
	}

	parsed.Scheme = scheme
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawPath = ""
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed, nil
}

// BuildServerOnboardingURL builds the public onboarding URL encoded in server QR codes.
// Supported modes are ServerQRModeLanding ("landing", default when empty) and ServerQRModeApp ("app").
func BuildServerOnboardingURL(siteURL, mode string) (string, error) {
	parsed, err := parseServerQRSiteURL(siteURL)
	if err != nil {
		return "", err
	}

	switch mode {
	case "", ServerQRModeLanding:
		landing := *parsed
		landing.Path = parsed.Path + "/landing"
		return landing.String(), nil
	case ServerQRModeApp:
		appURL := url.URL{
			Scheme: MobileQRLoginURLScheme,
			Host:   parsed.Host,
			Path:   parsed.Path,
		}
		return appURL.String(), nil
	default:
		return "", fmt.Errorf("unsupported server QR mode %q", mode)
	}
}

// BuildTeamInviteURL builds the signup URL for a team's invite ID.
func BuildTeamInviteURL(siteURL, inviteID string) (string, error) {
	parsed, err := parseServerQRSiteURL(siteURL)
	if err != nil {
		return "", err
	}
	trimmedID := strings.TrimSpace(inviteID)
	if trimmedID == "" {
		return "", errors.New("team invite ID is empty")
	}

	inviteURL := *parsed
	inviteURL.Path = parsed.Path + "/signup_user_complete/"
	inviteURL.RawQuery = url.Values{"id": {trimmedID}}.Encode()
	return inviteURL.String(), nil
}
