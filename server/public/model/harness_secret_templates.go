// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// HarnessSecretTemplate describes a workspace secret that administrators ask every user to
// fill in. Values still live in the user's own workspace secrets; the template only names
// the key and tells clients how to present it.
type HarnessSecretTemplate struct {
	Key         string `json:"Key"`
	Label       string `json:"Label"`
	Group       string `json:"Group,omitempty"`
	Description string `json:"Description,omitempty"`
	Placeholder string `json:"Placeholder,omitempty"`
	Sensitive   bool   `json:"Sensitive"`
	Required    bool   `json:"Required"`
}

const (
	HarnessEnvKeyMaxLen = 128

	harnessMaxSecretTemplates         = 100
	harnessMaxSharedEnv               = 100
	harnessMaxSharedEnvValueBytes     = 4096
	harnessMaxSecretTemplateLabel     = 120
	harnessMaxSecretTemplateGroup     = 80
	harnessMaxSecretTemplateDesc      = 1000
	harnessMaxSecretTemplatePlacehold = 120
	// Linux caps a single env string at 128 KiB. Each setting reaches processes as one env
	// var (the Helm server env, and the runner's BETTERMOST_SECRET_TEMPLATES manifest, which
	// is a subset of the templates), so the caps apply to the serialized JSON.
	harnessMaxSharedEnvJSONBytes       = 64 * 1024
	harnessMaxSecretTemplatesJSONBytes = 32 * 1024
)

var harnessEnvKeyRegexp = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)

// harnessReservedEnvKeyPrefixes blocks user secrets and admin shared env from injecting or
// overriding runner control-plane, security, runtime, binary-path, or Kubernetes-injected
// environment variables.
var harnessReservedEnvKeyPrefixes = []string{
	"BETTERMOST_",
	"HARNESS_",
	"BM_",
	"POD_",
	"KUBERNETES_",
	"NODE_",
	"LD_",
	"XDG_",
	"CODEX_BINARY",
	"CODEX_LAUNCH",
	"CODEX_HOME",
	"CLAUDE_BIN",
	"CLAUDE_CONFIG_DIR",
	"OPENCODE_BIN",
	"OPENCODE_SERVER_",
	"OPENCODE_START_",
	"OPENCODE_HOME",
}

// harnessReservedEnvKeys lists exact system/runtime environment variables that neither user
// secrets nor admin shared env may set.
var harnessReservedEnvKeys = map[string]struct{}{
	"WORKSPACE_ROOT": {},
	"PATH":           {},
	"HOME":           {},
	"SHELL":          {},
	"USER":           {},
	"UID":            {},
	"GID":            {},
	"TMPDIR":         {},
	"HTTP_PROXY":     {},
	"HTTPS_PROXY":    {},
	"ALL_PROXY":      {},
	"NO_PROXY":       {},
	"SSL_CERT_FILE":  {},
	"SSL_CERT_DIR":   {},
}

// IsReservedHarnessEnvKey reports whether key is owned by the runner or the platform and
// must never come from user secrets or admin shared env.
func IsReservedHarnessEnvKey(key string) bool {
	if _, exact := harnessReservedEnvKeys[key]; exact {
		return true
	}
	for _, prefix := range harnessReservedEnvKeyPrefixes {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

// IsValidHarnessEnvKey reports whether key is a POSIX-style environment variable name that
// fits the runner's limits. It does not check reserved keys.
func IsValidHarnessEnvKey(key string) bool {
	return key != "" && len(key) <= HarnessEnvKeyMaxLen && harnessEnvKeyRegexp.MatchString(key)
}

func validateHarnessEnvKey(field, key string) error {
	if !IsValidHarnessEnvKey(key) {
		return fmt.Errorf("%s: %q must use uppercase letters, digits and underscores, start with a letter or underscore, and be at most %d characters", field, key, HarnessEnvKeyMaxLen)
	}
	if IsReservedHarnessEnvKey(key) {
		return fmt.Errorf("%s: %q is reserved for the agent runner", field, key)
	}
	return nil
}

// ValidateHarnessSharedEnv checks admin-managed env values injected into every runner.
func ValidateHarnessSharedEnv(env map[string]string) error {
	if len(env) > harnessMaxSharedEnv {
		return fmt.Errorf("SharedEnv: at most %d entries are allowed", harnessMaxSharedEnv)
	}
	for key, value := range env {
		if err := validateHarnessEnvKey("SharedEnv", key); err != nil {
			return err
		}
		if len(value) > harnessMaxSharedEnvValueBytes {
			return fmt.Errorf("SharedEnv: value of %q is longer than %d bytes", key, harnessMaxSharedEnvValueBytes)
		}
		if strings.ContainsRune(value, 0) || !utf8.ValidString(value) {
			return fmt.Errorf("SharedEnv: value of %q must be valid UTF-8 without NUL bytes", key)
		}
	}
	if data, err := json.Marshal(env); err != nil || len(data) > harnessMaxSharedEnvJSONBytes {
		return fmt.Errorf("SharedEnv: is longer than %d bytes as JSON", harnessMaxSharedEnvJSONBytes)
	}
	return nil
}

func checkHarnessTemplateText(key, field, value string, maxLen int, required bool) error {
	if required && strings.TrimSpace(value) == "" {
		return fmt.Errorf("SecretTemplates: %s of %q is required", field, key)
	}
	if utf8.RuneCountInString(value) > maxLen {
		return fmt.Errorf("SecretTemplates: %s of %q is longer than %d characters", field, key, maxLen)
	}
	return nil
}

// ValidateHarnessSecretTemplates checks admin-defined secret templates. Template keys must be
// valid secret keys, unique, and must not collide with shared env keys.
func ValidateHarnessSecretTemplates(templates []HarnessSecretTemplate, sharedEnv map[string]string) error {
	if len(templates) > harnessMaxSecretTemplates {
		return fmt.Errorf("SecretTemplates: at most %d templates are allowed", harnessMaxSecretTemplates)
	}
	seen := make(map[string]struct{}, len(templates))
	for _, t := range templates {
		if err := validateHarnessEnvKey("SecretTemplates", t.Key); err != nil {
			return err
		}
		if _, dup := seen[t.Key]; dup {
			return fmt.Errorf("SecretTemplates: key %q is defined more than once", t.Key)
		}
		seen[t.Key] = struct{}{}
		if _, shared := sharedEnv[t.Key]; shared {
			return fmt.Errorf("SecretTemplates: key %q is also set in SharedEnv", t.Key)
		}
		if err := checkHarnessTemplateText(t.Key, "Label", t.Label, harnessMaxSecretTemplateLabel, true); err != nil {
			return err
		}
		if err := checkHarnessTemplateText(t.Key, "Group", t.Group, harnessMaxSecretTemplateGroup, false); err != nil {
			return err
		}
		if err := checkHarnessTemplateText(t.Key, "Description", t.Description, harnessMaxSecretTemplateDesc, false); err != nil {
			return err
		}
		if err := checkHarnessTemplateText(t.Key, "Placeholder", t.Placeholder, harnessMaxSecretTemplatePlacehold, false); err != nil {
			return err
		}
	}
	if data, err := json.Marshal(templates); err != nil || len(data) > harnessMaxSecretTemplatesJSONBytes {
		return fmt.Errorf("SecretTemplates: are longer than %d bytes as JSON", harnessMaxSecretTemplatesJSONBytes)
	}
	return nil
}

// SortedHarnessSharedEnvKeys returns the shared env keys in a stable order.
func SortedHarnessSharedEnvKeys(env map[string]string) []string {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// AgentSecretTemplate is the client-facing form of HarnessSecretTemplate.
type AgentSecretTemplate struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Group       string `json:"group,omitempty"`
	Description string `json:"description,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
	Sensitive   bool   `json:"sensitive"`
	Required    bool   `json:"required"`
}

// AgentEnvironmentSecrets lists a user's workspace secret keys (never values) together with
// the admin-defined templates and the keys the admin manages for every runner.
type AgentEnvironmentSecrets struct {
	Keys          []string              `json:"keys"`
	Templates     []AgentSecretTemplate `json:"templates"`
	SharedEnvKeys []string              `json:"shared_env_keys"`
}

// NewAgentEnvironmentSecrets builds the client view from the user's keys and HarnessSettings.
// Invalid admin settings are left out, matching what runners receive.
func NewAgentEnvironmentSecrets(keys []string, harness HarnessSettings) *AgentEnvironmentSecrets {
	out := &AgentEnvironmentSecrets{
		Keys:          keys,
		Templates:     []AgentSecretTemplate{},
		SharedEnvKeys: []string{},
	}
	if out.Keys == nil {
		out.Keys = []string{}
	}
	if ValidateHarnessSharedEnv(harness.SharedEnv) == nil {
		out.SharedEnvKeys = SortedHarnessSharedEnvKeys(harness.SharedEnv)
	}
	if ValidateHarnessSecretTemplates(harness.SecretTemplates, harness.SharedEnv) == nil {
		for _, t := range harness.SecretTemplates {
			out.Templates = append(out.Templates, AgentSecretTemplate(t))
		}
	}
	return out
}
