// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

// SecretTemplatesManifestEnvKey carries the values-free list of admin-defined secret templates
// into every runner, so agents and skills can tell which credentials exist and check which are
// missing by looking for the env var of each key.
const SecretTemplatesManifestEnvKey = "BETTERMOST_SECRET_TEMPLATES"

// AgentEnvKeysEnvKey lists, comma-separated, the shared env and secret template keys. The
// runner passes only allowlisted vars to agent processes, and adds these keys to the list.
const AgentEnvKeysEnvKey = "BETTERMOST_AGENT_ENV_KEYS"

// RunnerAdminEnv is the admin-managed part of a runner's environment.
type RunnerAdminEnv struct {
	SharedEnv       map[string]string
	SecretTemplates []model.HarnessSecretTemplate
}

// RunnerAdminEnvFunc reads RunnerAdminEnv from the live server config, so changes reach
// runners on their next recreate without a server restart.
type RunnerAdminEnvFunc func() RunnerAdminEnv

// RunnerAdminEnvFromSettings extracts RunnerAdminEnv from HarnessSettings. It drops entries
// that fail validation, so a config edited outside the System Console cannot inject reserved
// keys into runners.
func RunnerAdminEnvFromSettings(harness model.HarnessSettings) RunnerAdminEnv {
	out := RunnerAdminEnv{}
	if model.ValidateHarnessSharedEnv(harness.SharedEnv) == nil && len(harness.SharedEnv) > 0 {
		out.SharedEnv = make(map[string]string, len(harness.SharedEnv))
		for k, v := range harness.SharedEnv {
			out.SharedEnv[k] = v
		}
	}
	if model.ValidateHarnessSecretTemplates(harness.SecretTemplates, harness.SharedEnv) == nil && len(harness.SecretTemplates) > 0 {
		out.SecretTemplates = append([]model.HarnessSecretTemplate(nil), harness.SecretTemplates...)
	}
	return out
}

func resolveRunnerAdminEnv(fn RunnerAdminEnvFunc) RunnerAdminEnv {
	if fn == nil {
		return RunnerAdminEnv{}
	}
	return fn()
}

// IsSharedKey reports whether key is admin-managed and therefore not a user secret.
func (e RunnerAdminEnv) IsSharedKey(key string) bool {
	_, ok := e.SharedEnv[key]
	return ok
}

// Template returns the secret template for key, if any.
func (e RunnerAdminEnv) Template(key string) (model.HarnessSecretTemplate, bool) {
	for _, t := range e.SecretTemplates {
		if t.Key == key {
			return t, true
		}
	}
	return model.HarnessSecretTemplate{}, false
}

type secretTemplateManifestEntry struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Group       string `json:"group,omitempty"`
	Description string `json:"description,omitempty"`
	Required    bool   `json:"required"`
	Sensitive   bool   `json:"sensitive"`
}

// envPairs returns the admin-managed env vars in a stable order: shared env sorted by key,
// then the secret templates manifest when templates are defined, then the agent key list.
func (e RunnerAdminEnv) envPairs() [][2]string {
	pairs := make([][2]string, 0, len(e.SharedEnv)+2)
	sharedKeys := model.SortedHarnessSharedEnvKeys(e.SharedEnv)
	for _, k := range sharedKeys {
		pairs = append(pairs, [2]string{k, e.SharedEnv[k]})
	}
	if len(e.SecretTemplates) > 0 {
		manifest := make([]secretTemplateManifestEntry, 0, len(e.SecretTemplates))
		for _, t := range e.SecretTemplates {
			manifest = append(manifest, secretTemplateManifestEntry{
				Key:         t.Key,
				Label:       t.Label,
				Group:       t.Group,
				Description: t.Description,
				Required:    t.Required,
				Sensitive:   t.Sensitive,
			})
		}
		if data, err := json.Marshal(manifest); err == nil {
			pairs = append(pairs, [2]string{SecretTemplatesManifestEnvKey, string(data)})
		}
	}
	agentKeys := append([]string(nil), sharedKeys...)
	for _, t := range e.SecretTemplates {
		agentKeys = append(agentKeys, t.Key)
	}
	if len(agentKeys) > 0 {
		sort.Strings(agentKeys)
		pairs = append(pairs, [2]string{AgentEnvKeysEnvKey, strings.Join(agentKeys, ",")})
	}
	return pairs
}

// hash fingerprints the admin-managed env so a stopped runner created with different values
// is recreated on wake. It is empty when there is nothing admin-managed, so runners created
// before this setting existed are not recreated for it.
func (e RunnerAdminEnv) hash() string {
	pairs := e.envPairs()
	if len(pairs) == 0 {
		return ""
	}
	// JSON keeps the encoding unambiguous for values containing "=" or newlines.
	data, err := json.Marshal(pairs)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:16])
}

// ErrSecretValuePattern is returned when a templated secret value does not match the
// template's Pattern.
var ErrSecretValuePattern = errors.New("secret value does not match the template pattern")

// validateUserSecretChanges checks a user secret update against the static key rules and the
// admin-managed env: shared env keys cannot be set (they may be deleted, to clean up a value
// stored before the admin reserved the key), and templated values must match their Pattern.
func validateUserSecretChanges(set map[string]string, del []string, adminEnv RunnerAdminEnv) error {
	for k, v := range set {
		if err := validateSecretKey(k); err != nil {
			return err
		}
		if adminEnv.IsSharedKey(k) {
			return fmt.Errorf("%w: %w", ErrReservedSecretKey, store.NewErrInvalidInput("AgentEnvironmentSecret", "key", k))
		}
		if t, ok := adminEnv.Template(k); ok && t.Pattern != "" {
			re, err := model.CompileHarnessSecretTemplatePattern(t.Pattern)
			if err != nil || !re.MatchString(v) {
				return fmt.Errorf("%w: %w", ErrSecretValuePattern, store.NewErrInvalidInput("AgentEnvironmentSecret", "value", k))
			}
		}
	}
	for _, k := range del {
		if err := validateSecretKey(k); err != nil {
			return err
		}
	}
	return nil
}
