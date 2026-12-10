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

func parseServerQRSiteURL(siteURL string) (*url.URL, string, error) {
	trimmed := strings.TrimSpace(siteURL)
	if trimmed == "" {
		return nil, "", errors.New("site URL is empty")
	}

	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, "", err
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, "", fmt.Errorf("unsupported site URL scheme %q", parsed.Scheme)
	}
	if parsed.Host == "" {
		return nil, "", errors.New("site URL has no host")
	}
	if parsed.User != nil {
		return nil, "", errors.New("site URL must not include userinfo")
	}

	escapedPath := strings.TrimRight(parsed.EscapedPath(), "/")
	decodedPath, err := url.PathUnescape(escapedPath)
	if err != nil {
		return nil, "", err
	}

	parsed.Scheme = scheme
	parsed.Path = decodedPath
	parsed.RawPath = escapedPath
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed, escapedPath, nil
}

// ValidateServerQRSiteURL validates that siteURL is a safe HTTP(S) URL suitable for QR code encoding
// (non-empty host, no embedded userinfo credentials).
func ValidateServerQRSiteURL(siteURL string) error {
	_, _, err := parseServerQRSiteURL(siteURL)
	return err
}

// BuildServerOnboardingURL builds the public onboarding URL encoded in server QR codes.
// Supported modes are ServerQRModeLanding ("landing", default when empty) and ServerQRModeApp ("app").
func BuildServerOnboardingURL(siteURL, mode string) (string, error) {
	parsed, escapedPath, err := parseServerQRSiteURL(siteURL)
	if err != nil {
		return "", err
	}

	switch mode {
	case "", ServerQRModeLanding:
		landing := *parsed
		landing.Path = parsed.Path + "/landing"
		landing.RawPath = escapedPath + "/landing"
		return landing.String(), nil
	case ServerQRModeApp:
		appURL := url.URL{
			Scheme:  MobileQRLoginURLScheme,
			Host:    parsed.Host,
			Path:    parsed.Path,
			RawPath: escapedPath,
		}
		return appURL.String(), nil
	default:
		return "", fmt.Errorf("unsupported server QR mode %q", mode)
	}
}

// BuildTeamInviteURL builds the signup URL for a team's invite ID.
func BuildTeamInviteURL(siteURL, inviteID string) (string, error) {
	parsed, escapedPath, err := parseServerQRSiteURL(siteURL)
	if err != nil {
		return "", err
	}
	trimmedID := strings.TrimSpace(inviteID)
	if trimmedID == "" {
		return "", errors.New("team invite ID is empty")
	}

	inviteURL := *parsed
	inviteURL.Path = parsed.Path + "/signup_user_complete/"
	inviteURL.RawPath = escapedPath + "/signup_user_complete/"
	inviteURL.RawQuery = url.Values{"id": {trimmedID}}.Encode()
	return inviteURL.String(), nil
}
