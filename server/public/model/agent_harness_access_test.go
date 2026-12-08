// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestResolveAgentHarnessAccess(t *testing.T) {
	t.Parallel()

	mkCfg := func(enabled bool, mode string) *Config {
		cfg := &Config{}
		cfg.SetDefaults()
		cfg.HarnessSettings.Enable = new(enabled)
		if mode != "" {
			cfg.HarnessSettings.AccessMode = new(mode)
		} else {
			cfg.HarnessSettings.AccessMode = nil
		}
		return cfg
	}

	mkUser := func(propVal string, isBot bool, deleteAt int64) *User {
		u := &User{
			Id:       NewId(),
			Username: "testuser",
			IsBot:    isBot,
			DeleteAt: deleteAt,
		}
		if propVal != "" {
			u.Props = StringMap{UserPropsKeyAgentHarnessAccess: propVal}
		}
		return u
	}

	cases := []struct {
		name     string
		cfg      *Config
		user     *User
		override string
		want     bool
	}{
		{"nil config", nil, mkUser("", false, 0), "", false},
		{"nil user", mkCfg(true, HarnessAccessModeAll), nil, "", false},
		{"server disabled ignores enabled override", mkCfg(false, HarnessAccessModeAll), mkUser("", false, 0), UserAgentHarnessAccessEnabled, false},
		{"bot rejected even when enabled", mkCfg(true, HarnessAccessModeAll), mkUser("", true, 0), UserAgentHarnessAccessEnabled, false},
		{"deactivated user rejected even when enabled", mkCfg(true, HarnessAccessModeAll), mkUser("", false, 12345), UserAgentHarnessAccessEnabled, false},
		{"mode all default inherit -> allowed", mkCfg(true, HarnessAccessModeAll), mkUser("", false, 0), "", true},
		{"mode all explicit inherit -> allowed", mkCfg(true, HarnessAccessModeAll), mkUser("", false, 0), UserAgentHarnessAccessInherit, true},
		{"mode all explicit enabled -> allowed", mkCfg(true, HarnessAccessModeAll), mkUser("", false, 0), UserAgentHarnessAccessEnabled, true},
		{"mode all explicit disabled -> denied", mkCfg(true, HarnessAccessModeAll), mkUser("", false, 0), UserAgentHarnessAccessDisabled, false},
		{"mode nil defaults to all -> allowed", mkCfg(true, ""), mkUser("", false, 0), "", true},
		{"mode allowlist inherit -> denied", mkCfg(true, HarnessAccessModeAllowlist), mkUser("", false, 0), "", false},
		{"mode allowlist ignores untrusted user.Props enabled -> denied", mkCfg(true, HarnessAccessModeAllowlist), mkUser(UserAgentHarnessAccessEnabled, false, 0), "", false},
		{"mode allowlist explicit inherit -> denied", mkCfg(true, HarnessAccessModeAllowlist), mkUser("", false, 0), UserAgentHarnessAccessInherit, false},
		{"mode allowlist explicit disabled -> denied", mkCfg(true, HarnessAccessModeAllowlist), mkUser("", false, 0), UserAgentHarnessAccessDisabled, false},
		{"mode allowlist explicit enabled -> allowed", mkCfg(true, HarnessAccessModeAllowlist), mkUser("", false, 0), UserAgentHarnessAccessEnabled, true},
		{"mode allowlist case-insensitive enabled -> allowed", mkCfg(true, HarnessAccessModeAllowlist), mkUser("", false, 0), " ENABLED ", true},
		{"mode allowlist unknown override treated as inherit -> denied", mkCfg(true, HarnessAccessModeAllowlist), mkUser("", false, 0), "bogus", false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, ResolveAgentHarnessAccess(tc.cfg, tc.user, tc.override))
		})
	}
}

func TestHarnessSettingsAccessModeValidation(t *testing.T) {
	t.Parallel()

	cfg := &Config{}
	cfg.SetDefaults()
	require.NotNil(t, cfg.HarnessSettings.AccessMode)
	assert.Equal(t, HarnessAccessModeAll, *cfg.HarnessSettings.AccessMode)
	assert.Nil(t, cfg.IsValid())

	cfg.HarnessSettings.AccessMode = new(HarnessAccessModeAllowlist)
	assert.Nil(t, cfg.IsValid())

	cfg.HarnessSettings.AccessMode = new("invalid-mode")
	appErr := cfg.IsValid()
	require.NotNil(t, appErr)
	assert.Equal(t, "model.config.is_valid.harness.access_mode.app_error", appErr.Id)
}

func TestUserAgentHarnessAccessPropSanitization(t *testing.T) {
	t.Parallel()

	t.Run("ClearNonProfileFields strips agent_harness_access for non-admin without mutating original map", func(t *testing.T) {
		origProps := StringMap{
			UserPropsKeyAgentHarnessAccess: UserAgentHarnessAccessDisabled,
			"customStatus":                 "busy",
		}
		u := &User{Id: NewId(), Props: origProps}
		u.ClearNonProfileFields(false)
		assert.NotContains(t, u.Props, UserPropsKeyAgentHarnessAccess)
		assert.Equal(t, "busy", u.Props["customStatus"])
		assert.Equal(t, UserAgentHarnessAccessDisabled, origProps[UserPropsKeyAgentHarnessAccess])
	})

	t.Run("ClearNonProfileFields preserves agent_harness_access for admin", func(t *testing.T) {
		u := &User{
			Id: NewId(),
			Props: StringMap{
				UserPropsKeyAgentHarnessAccess: UserAgentHarnessAccessEnabled,
			},
		}
		u.ClearNonProfileFields(true)
		assert.Equal(t, UserAgentHarnessAccessEnabled, u.Props[UserPropsKeyAgentHarnessAccess])
	})

	t.Run("SanitizeInput strips agent_harness_access for non-admin", func(t *testing.T) {
		u := &User{
			Email: "alice@example.com",
			Props: StringMap{
				UserPropsKeyAgentHarnessAccess: UserAgentHarnessAccessEnabled,
				"other":                        "keep",
			},
		}
		u.SanitizeInput(false)
		assert.NotContains(t, u.Props, UserPropsKeyAgentHarnessAccess)
		assert.Equal(t, "keep", u.Props["other"])
	})
}
