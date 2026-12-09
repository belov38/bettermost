// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"errors"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestResolveNodeID(t *testing.T) {
	newID := func() string { return "rand-id" }
	host := func(h string, err error) func() (string, error) {
		return func() (string, error) { return h, err }
	}
	env := func(v string) func(string) string {
		return func(k string) string {
			if k == "POD_NAME" {
				return v
			}
			return ""
		}
	}

	long := strings.Repeat("é", 200)

	tests := []struct {
		name       string
		configured string
		pod        string
		hostname   func() (string, error)
		wantID     string
		wantSource string
		wantRunes  int
	}{
		{"configured wins", "n1", "p1", host("h1", nil), "n1", NodeIDSourceConfig, 0},
		{"blank configured falls to pod", "  ", "p1", host("h1", nil), "p1", NodeIDSourcePodName, 0},
		{"pod name trimmed", "", " p1\n", host("h1", nil), "p1", NodeIDSourcePodName, 0},
		{"hostname", "", "", host("h1", nil), "h1", NodeIDSourceHostname, 0},
		{"hostname error", "", "", host("", errors.New("boom")), "rand-id", NodeIDSourceRandom, 0},
		{"hostname empty", "", "", host("  ", nil), "rand-id", NodeIDSourceRandom, 0},
		{"truncated by runes", "", long, host("h1", nil), "", NodeIDSourcePodName, 128},
		{"exact 128 runes unchanged", strings.Repeat("x", 128), "", host("h1", nil), strings.Repeat("x", 128), NodeIDSourceConfig, 0},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			id, source := ResolveNodeID(tc.configured, env(tc.pod), tc.hostname, newID)
			assert.Equal(t, tc.wantSource, source)
			if tc.wantRunes > 0 {
				assert.Len(t, []rune(id), tc.wantRunes)
			} else {
				assert.Equal(t, tc.wantID, id)
			}
		})
	}

	t.Run("oversized identities with same 128-rune prefix remain distinct", func(t *testing.T) {
		prefix := strings.Repeat("a", 128)
		idOne, srcOne := ResolveNodeID(prefix+"-one", env(""), host("h1", nil), newID)
		idTwo, srcTwo := ResolveNodeID(prefix+"-two", env(""), host("h1", nil), newID)
		idOneAgain, _ := ResolveNodeID(prefix+"-one", env(""), host("h1", nil), newID)

		assert.Equal(t, NodeIDSourceConfig, srcOne)
		assert.Equal(t, NodeIDSourceConfig, srcTwo)
		assert.LessOrEqual(t, len([]rune(idOne)), 128)
		assert.LessOrEqual(t, len([]rune(idTwo)), 128)
		assert.NotEqual(t, idOne, idTwo, "distinct oversized NodeIDs must not collide")
		assert.Equal(t, idOne, idOneAgain, "bounded NodeID must be deterministic")
	})
}
