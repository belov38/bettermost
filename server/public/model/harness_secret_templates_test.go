// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestValidateHarnessSharedEnv(t *testing.T) {
	require.NoError(t, ValidateHarnessSharedEnv(nil))
	require.NoError(t, ValidateHarnessSharedEnv(map[string]string{"TOOL_SERVER_A_URL": "tcp://a/base", "_X": ""}))

	for _, key := range []string{"", "lower", "1X", "A-B", "PATH", "HTTPS_PROXY", "BETTERMOST_RUNNER_TOKEN", "LD_PRELOAD", "KUBERNETES_SERVICE_HOST", strings.Repeat("A", HarnessEnvKeyMaxLen+1)} {
		assert.Error(t, ValidateHarnessSharedEnv(map[string]string{key: "v"}), "key %q", key)
	}
	assert.Error(t, ValidateHarnessSharedEnv(map[string]string{"A": strings.Repeat("x", 4097)}))
	assert.Error(t, ValidateHarnessSharedEnv(map[string]string{"A": "a\x00b"}))

	big := map[string]string{}
	for i := 0; i < 20; i++ {
		big[fmt.Sprintf("K_%d", i)] = strings.Repeat("x", 4000)
	}
	assert.Error(t, ValidateHarnessSharedEnv(big), "total size is capped")
}

func TestValidateHarnessSecretTemplates(t *testing.T) {
	valid := []HarnessSecretTemplate{
		{Group: "Server A", Key: "TOOL_SERVER_A_USER", Label: "Login", Required: true},
		{Group: "Server A", Key: "TOOL_SERVER_A_PASSWORD", Label: "Password", Sensitive: true, Pattern: `\S{8,}`},
	}
	require.NoError(t, ValidateHarnessSecretTemplates(valid, nil))
	require.NoError(t, ValidateHarnessSecretTemplates(nil, nil))

	cases := map[string][]HarnessSecretTemplate{
		"reserved key":   {{Key: "HOME", Label: "x"}},
		"invalid key":    {{Key: "tool", Label: "x"}},
		"missing label":  {{Key: "A", Label: "  "}},
		"duplicate key":  {{Key: "A", Label: "x"}, {Key: "A", Label: "y"}},
		"bad pattern":    {{Key: "A", Label: "x", Pattern: "("}},
		"RE2 lookahead":  {{Key: "A", Label: "x", Pattern: "(?=a)"}},
		"long label":     {{Key: "A", Label: strings.Repeat("x", 121)}},
		"long desc":      {{Key: "A", Label: "x", Description: strings.Repeat("x", 1001)}},
		"shared env key": {{Key: "TOOL_URL", Label: "x"}},
		"group escape":   {{Key: "A", Label: "x", Pattern: "a)|(?:b"}},
	}
	var huge []HarnessSecretTemplate
	for i := 0; i < 40; i++ {
		huge = append(huge, HarnessSecretTemplate{Key: fmt.Sprintf("K_%d", i), Label: "x", Description: strings.Repeat("d", 1000)})
	}
	cases["manifest too large"] = huge
	for name, templates := range cases {
		assert.Error(t, ValidateHarnessSecretTemplates(templates, map[string]string{"TOOL_URL": "u"}), name)
	}

	re, err := CompileHarnessSecretTemplatePattern(`[0-9]{4}|x`)
	require.NoError(t, err)
	assert.True(t, re.MatchString("1234"))
	assert.True(t, re.MatchString("x"))
	assert.False(t, re.MatchString("12345"), "pattern must match the whole value")
	assert.False(t, re.MatchString("1234x"))
}

func TestHarnessSettingsIsValid_SecretTemplatesAndSharedEnv(t *testing.T) {
	hs := HarnessSettings{}
	hs.SetDefaults()
	require.Nil(t, hs.isValid())

	hs.SharedEnv = map[string]string{"PATH": "/x"}
	appErr := hs.isValid()
	require.NotNil(t, appErr)
	assert.Equal(t, "model.config.is_valid.harness.shared_env.app_error", appErr.Id)

	hs.SharedEnv = map[string]string{"TOOL_URL": "u"}
	hs.SecretTemplates = []HarnessSecretTemplate{{Key: "TOOL_URL", Label: "x"}}
	appErr = hs.isValid()
	require.NotNil(t, appErr)
	assert.Equal(t, "model.config.is_valid.harness.secret_templates.app_error", appErr.Id)
}

func TestNewAgentEnvironmentSecrets(t *testing.T) {
	hs := HarnessSettings{}
	hs.SetDefaults()
	got := NewAgentEnvironmentSecrets(nil, hs)
	assert.Equal(t, []string{}, got.Keys)
	assert.Equal(t, []AgentSecretTemplate{}, got.Templates)
	assert.Equal(t, []string{}, got.SharedEnvKeys)

	hs.SharedEnv = map[string]string{"B_URL": "secret-ish", "A_URL": "x"}
	hs.SecretTemplates = []HarnessSecretTemplate{{Key: "TOKEN", Label: "Token", Sensitive: true, Pattern: "x+"}}
	got = NewAgentEnvironmentSecrets([]string{"TOKEN"}, hs)
	assert.Equal(t, []string{"A_URL", "B_URL"}, got.SharedEnvKeys)
	require.Len(t, got.Templates, 1)
	assert.Equal(t, AgentSecretTemplate{Key: "TOKEN", Label: "Token", Sensitive: true, Pattern: "x+"}, got.Templates[0])
}
