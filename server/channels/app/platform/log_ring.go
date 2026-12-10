// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"bytes"
	"encoding/json"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/config"
)

// The server keeps its newest log lines in memory, so the System Console, the cluster logs query
// and the Support Packet can read them without a log file. At a few hundred bytes a line, the
// line cap keeps the last minutes to hours of logs; the byte caps bound memory when lines are long.
const (
	logRingMaxLines     = 5000
	logRingMaxBytes     = 8 << 20
	logRingMaxLineBytes = 64 << 10

	logRingTargetName = "_defMemory"
)

// logRing is an io.Writer that keeps the newest lines written to it.
type logRing struct {
	maxBytes     int
	maxLineBytes int

	mu    sync.Mutex
	lines []string
	start int // index of the oldest line
	count int
	size  int // bytes held by the lines
}

func newLogRing(maxLines, maxBytes, maxLineBytes int) *logRing {
	return &logRing{
		maxBytes:     maxBytes,
		maxLineBytes: maxLineBytes,
		lines:        make([]string, maxLines),
	}
}

// Write stores each non-empty line of p, cut to maxLineBytes, evicting the oldest lines to stay
// within the caps. A log target writes one record, ending with a newline, per call.
func (r *logRing) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	for line := range bytes.SplitSeq(p, []byte{'\n'}) {
		if len(line) == 0 {
			continue
		}
		if len(line) > r.maxLineBytes {
			line = truncateRingLine(line, r.maxLineBytes)
		}
		r.push(string(line))
	}
	return len(p), nil
}

func (r *logRing) push(line string) {
	for r.count > 0 && (r.count == len(r.lines) || r.size+len(line) > r.maxBytes) {
		r.size -= len(r.lines[r.start])
		r.lines[r.start] = ""
		r.start = (r.start + 1) % len(r.lines)
		r.count--
	}
	r.lines[(r.start+r.count)%len(r.lines)] = line
	r.count++
	r.size += len(line)
}

// Lines returns a copy of the lines held, oldest first.
func (r *logRing) Lines() []string {
	if r == nil {
		return nil
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	lines := make([]string, r.count)
	for i := range lines {
		lines[i] = r.lines[(r.start+i)%len(r.lines)]
	}
	return lines
}

// Bytes returns the lines held, oldest first, each followed by a newline.
func (r *logRing) Bytes() []byte {
	lines := r.Lines()
	if len(lines) == 0 {
		return nil
	}
	return []byte(strings.Join(lines, "\n") + "\n")
}

// truncateRingLine caps an oversized log line to maxBytes without splitting multibyte UTF-8 runes.
// For valid JSON log records, it emits a compact valid JSON object preserving timestamp, level,
// a UTF-8-safe message prefix, and a truncated indicator so downstream JSON log filters keep working.
func truncateRingLine(line []byte, maxBytes int) []byte {
	if len(line) <= maxBytes || maxBytes <= 0 {
		return line
	}
	var raw struct {
		Timestamp string `json:"timestamp"`
		Level     string `json:"level"`
		Msg       string `json:"msg"`
	}
	if len(line) > 0 && line[0] == '{' && json.Unmarshal(line, &raw) == nil && (raw.Timestamp != "" || raw.Level != "" || raw.Msg != "") {
		type truncatedRecord struct {
			Timestamp string `json:"timestamp,omitempty"`
			Level     string `json:"level,omitempty"`
			Msg       string `json:"msg,omitempty"`
			Truncated bool   `json:"truncated"`
		}
		rec := truncatedRecord{
			Timestamp: raw.Timestamp,
			Level:     raw.Level,
			Truncated: true,
		}
		if base, err := json.Marshal(rec); err == nil && len(base) <= maxBytes {
			budget := maxBytes - len(base) - len(`,"msg":""`)
			if budget > 0 && raw.Msg != "" {
				rec.Msg = trimUTF8Bytes(raw.Msg, budget)
				for {
					encoded, mErr := json.Marshal(rec)
					if mErr == nil && len(encoded) <= maxBytes {
						return encoded
					}
					if len(rec.Msg) == 0 {
						break
					}
					rec.Msg = trimUTF8Bytes(rec.Msg, len(rec.Msg)/2)
				}
			}
			return base
		}
	}
	return []byte(trimUTF8Bytes(string(line), maxBytes))
}

func trimUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	if maxBytes <= 0 {
		return ""
	}
	n := maxBytes
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// addLogRingTarget adds the target that writes logger's records to the ring, as JSON, at the
// console log level whether or not the console is on.
func (ps *PlatformService) addLogRingTarget(logger *mlog.Logger, s *model.LogSettings) error {
	levels, err := config.StdLevels(model.SafeDereference(s.ConsoleLevel))
	if err != nil {
		// The console level is only validated while the console is on
		levels, err = config.StdLevels(mlog.LvlInfo.Name)
		if err != nil {
			return err
		}
	}
	return mlog.AddNamedWriterTarget(logger, logRingTargetName, ps.logRing, true, levels...)
}
