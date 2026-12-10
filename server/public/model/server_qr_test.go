// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestBuildServerOnboardingURL(t *testing.T) {
	t.Run("landing mode", func(t *testing.T) {
		cases := []struct {
			name     string
			siteURL  string
			mode     string
			expected string
		}{
			{
				name:     "bare host explicit landing",
				siteURL:  "https://chat.example.com",
				mode:     ServerQRModeLanding,
				expected: "https://chat.example.com/landing",
			},
			{
				name:     "empty mode defaults to landing",
				siteURL:  "https://chat.example.com",
				mode:     "",
				expected: "https://chat.example.com/landing",
			},
			{
				name:     "trailing slash normalized",
				siteURL:  "https://chat.example.com/",
				mode:     ServerQRModeLanding,
				expected: "https://chat.example.com/landing",
			},
			{
				name:     "subpath without trailing slash",
				siteURL:  "https://chat.example.com/mm",
				mode:     ServerQRModeLanding,
				expected: "https://chat.example.com/mm/landing",
			},
			{
				name:     "subpath with trailing slash",
				siteURL:  "https://chat.example.com/mm/",
				mode:     ServerQRModeLanding,
				expected: "https://chat.example.com/mm/landing",
			},
			{
				name:     "http with port and surrounding whitespace",
				siteURL:  "  http://localhost:8065/sub/  ",
				mode:     ServerQRModeLanding,
				expected: "http://localhost:8065/sub/landing",
			},
			{
				name:     "subpath with escaped slash preserved",
				siteURL:  "https://chat.example.com/org%2Fchat/",
				mode:     ServerQRModeLanding,
				expected: "https://chat.example.com/org%2Fchat/landing",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				got, err := BuildServerOnboardingURL(tc.siteURL, tc.mode)
				require.NoError(t, err)
				require.Equal(t, tc.expected, got)
			})
		}
	})

	t.Run("app mode", func(t *testing.T) {
		cases := []struct {
			name     string
			siteURL  string
			expected string
		}{
			{
				name:     "bare host",
				siteURL:  "https://chat.example.com",
				expected: "bettermost://chat.example.com",
			},
			{
				name:     "trailing slash stripped",
				siteURL:  "https://chat.example.com/",
				expected: "bettermost://chat.example.com",
			},
			{
				name:     "subpath preserved without trailing slash",
				siteURL:  "https://chat.example.com/mm/",
				expected: "bettermost://chat.example.com/mm",
			},
			{
				name:     "port preserved",
				siteURL:  "http://localhost:8065/chat",
				expected: "bettermost://localhost:8065/chat",
			},
			{
				name:     "subpath with escaped slash preserved",
				siteURL:  "https://chat.example.com/org%2Fchat/",
				expected: "bettermost://chat.example.com/org%2Fchat",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				got, err := BuildServerOnboardingURL(tc.siteURL, ServerQRModeApp)
				require.NoError(t, err)
				require.Equal(t, tc.expected, got)
			})
		}
	})

	t.Run("errors", func(t *testing.T) {
		cases := []struct {
			name    string
			siteURL string
			mode    string
		}{
			{name: "empty site URL", siteURL: "", mode: ServerQRModeLanding},
			{name: "whitespace site URL", siteURL: "   ", mode: ServerQRModeLanding},
			{name: "missing scheme", siteURL: "chat.example.com", mode: ServerQRModeLanding},
			{name: "missing host", siteURL: "https://", mode: ServerQRModeLanding},
			{name: "unsupported scheme", siteURL: "javascript://alert(1)", mode: ServerQRModeLanding},
			{name: "invalid URL", siteURL: "://bad", mode: ServerQRModeLanding},
			{name: "userinfo with password", siteURL: "https://user:pass@chat.example.com", mode: ServerQRModeLanding},
			{name: "userinfo username only", siteURL: "https://user@chat.example.com", mode: ServerQRModeApp},
			{name: "empty userinfo", siteURL: "https://@chat.example.com", mode: ServerQRModeLanding},
			{name: "unsupported mode", siteURL: "https://chat.example.com", mode: "unknown"},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				got, err := BuildServerOnboardingURL(tc.siteURL, tc.mode)
				require.Error(t, err)
				require.Empty(t, got)
			})
		}
	})
}

func TestBuildTeamInviteURL(t *testing.T) {
	got, err := BuildTeamInviteURL("https://chat.example.com/mm/", "abc123")
	require.NoError(t, err)
	require.Equal(t, "https://chat.example.com/mm/signup_user_complete/?id=abc123", got)

	got, err = BuildTeamInviteURL("https://chat.example.com", "abc123")
	require.NoError(t, err)
	require.Equal(t, "https://chat.example.com/signup_user_complete/?id=abc123", got)

	got, err = BuildTeamInviteURL("https://chat.example.com/org%2Fchat/", "abc123")
	require.NoError(t, err)
	require.Equal(t, "https://chat.example.com/org%2Fchat/signup_user_complete/?id=abc123", got)

	_, err = BuildTeamInviteURL("", "abc123")
	require.Error(t, err)

	_, err = BuildTeamInviteURL("https://chat.example.com", "")
	require.Error(t, err)

	_, err = BuildTeamInviteURL("https://user:pass@chat.example.com", "abc123")
	require.Error(t, err)

	_, err = BuildTeamInviteURL("https://@chat.example.com", "abc123")
	require.Error(t, err)

	require.NoError(t, ValidateServerQRSiteURL("https://chat.example.com/org%2Fchat/"))
	require.Error(t, ValidateServerQRSiteURL(""))
	require.Error(t, ValidateServerQRSiteURL("https://user:pass@chat.example.com"))
	require.Error(t, ValidateServerQRSiteURL("https://@chat.example.com"))
}
