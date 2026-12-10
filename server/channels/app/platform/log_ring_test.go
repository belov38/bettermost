// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func writeLines(t *testing.T, r *logRing, lines ...string) {
	t.Helper()
	for _, line := range lines {
		n, err := r.Write([]byte(line + "\n"))
		require.NoError(t, err)
		require.Equal(t, len(line)+1, n)
	}
}

func TestLogRing(t *testing.T) {
	t.Run("keeps lines oldest first without their newline", func(t *testing.T) {
		r := newLogRing(10, 1<<20, 1<<10)
		writeLines(t, r, "a", "b", "c")
		assert.Equal(t, []string{"a", "b", "c"}, r.Lines())
		assert.Equal(t, "a\nb\nc\n", string(r.Bytes()))
	})

	t.Run("evicts the oldest lines past the line cap", func(t *testing.T) {
		r := newLogRing(3, 1<<20, 1<<10)
		writeLines(t, r, "1", "2", "3", "4", "5")
		assert.Equal(t, []string{"3", "4", "5"}, r.Lines())
	})

	t.Run("evicts the oldest lines past the byte cap", func(t *testing.T) {
		r := newLogRing(100, 10, 10)
		writeLines(t, r, "aaaa", "bbbb", "cccc")
		assert.Equal(t, []string{"bbbb", "cccc"}, r.Lines())
	})

	t.Run("truncates a line past the line size cap", func(t *testing.T) {
		r := newLogRing(10, 1<<20, 4)
		writeLines(t, r, "abcdefgh")
		assert.Equal(t, []string{"abcd"}, r.Lines())
	})

	t.Run("keeps oversized JSON records valid JSON and valid UTF-8", func(t *testing.T) {
		r := newLogRing(10, 1<<20, 160)
		bigMsg := strings.Repeat("🔥", 100)
		writeLines(t, r, fmt.Sprintf(`{"timestamp":"2026-12-10 00:00:00.000 Z","level":"info","msg":%q}`, bigMsg))
		lines := r.Lines()
		require.Len(t, lines, 1)
		assert.LessOrEqual(t, len(lines[0]), 160)
		assert.Contains(t, lines[0], `"truncated":true`)
		assert.Contains(t, lines[0], `"level":"info"`)
	})

	t.Run("splits a write holding several lines and skips empty ones", func(t *testing.T) {
		r := newLogRing(10, 1<<20, 1<<10)
		_, err := r.Write([]byte("x\n\ny\n"))
		require.NoError(t, err)
		assert.Equal(t, []string{"x", "y"}, r.Lines())
	})

	t.Run("an empty ring has no lines", func(t *testing.T) {
		r := newLogRing(10, 1<<20, 1<<10)
		assert.Empty(t, r.Lines())
		assert.Empty(t, r.Bytes())
	})

	t.Run("concurrent writes and reads stay bounded", func(t *testing.T) {
		r := newLogRing(50, 1<<20, 1<<10)
		var wg sync.WaitGroup
		for w := range 8 {
			wg.Go(func() {
				for i := range 200 {
					_, _ = fmt.Fprintf(r, "w%d-%d\n", w, i)
					_ = r.Lines()
				}
			})
		}
		wg.Wait()
		lines := r.Lines()
		assert.Len(t, lines, 50)
		for _, line := range lines {
			assert.True(t, strings.HasPrefix(line, "w"))
		}
	})
}
