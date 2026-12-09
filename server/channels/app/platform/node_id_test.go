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
}
