// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/hashicorp/go-multierror"
	"github.com/mattermost/logr/v2"
	"github.com/pkg/errors"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/public/utils"
	"github.com/mattermost/mattermost/server/v8/config"
)

func (ps *PlatformService) Log() mlog.LoggerIFace {
	return ps.logger
}

func (ps *PlatformService) ReconfigureLogger() error {
	return ps.initLogging()
}

// initLogging initializes and configures the logger(s). This may be called more than once.
func (ps *PlatformService) initLogging() error {
	ps.logConfigMu.Lock()
	defer ps.logConfigMu.Unlock()

	cfg := ps.Config()

	// create the app logger if needed
	if ps.logger == nil {
		var err error
		ps.logger, err = mlog.NewLogger(
			mlog.MaxFieldLen(*cfg.LogSettings.MaxFieldSize),
			mlog.StackFilter("log"),
		)
		if err != nil {
			return err
		}
	}

	// Validate log and audit file paths before configuring any target. ConfigureTargets opens
	// the target files, so a check placed after it would already have written outside the root.
	logPathErr := config.ValidateLogPaths(cfg, ps.recordActiveManagedDirs(cfg), ps.getLogRootPath())
	if logPathErr != nil && config.IsLogPathEnforcementEnabled(cfg) {
		// At startup this aborts the boot via platform.New. On a config reload it leaves the
		// previously configured (valid) targets in place, so the offending file is never opened.
		return logPathErr
	}

	// configure app logger. This will replace any existing targets with new ones as defined in the config.
	if err := ps.ConfigureLogger("logging", ps.logger, &cfg.LogSettings); err != nil {
		// if the config is locked then a unit test has already configured and locked the logger; not an error.
		if !errors.Is(err, mlog.ErrConfigurationLock) {
			// revert to default logger if the config is invalid
			if !ps.skipGlobalLogger {
				mlog.InitGlobalLogger(nil)
			}
			return err
		}

		// The test's targets stay as they are, so the ring is added to them once
		var ringErr error
		ps.logRingLockedOnce.Do(func() {
			ringErr = ps.addLogRingTarget(ps.logger, &cfg.LogSettings)
		})
		if ringErr != nil {
			return ringErr
		}
	}

	if !ps.skipGlobalLogger {
		// redirect default Go logger to app logger.
		ps.logger.RedirectStdLog(mlog.LvlWarn)

		// use the app logger as the global logger (eventually remove all instances of global logging).
		mlog.InitGlobalLogger(ps.logger)
	}

	// logged after the targets are configured so the line reaches them rather than the default logger
	if logPathErr != nil {
		ps.logger.Error(config.LogPathInvalidWarning, mlog.Err(logPathErr))
	}

	return nil
}

func (ps *PlatformService) Logger() *mlog.Logger {
	return ps.logger
}

// LoggerMetricsCollector returns the collector for logger metrics, or nil if metrics are disabled.
func (ps *PlatformService) LoggerMetricsCollector() mlog.MetricsCollector {
	if ps.metrics == nil || ps.metricsIFace == nil {
		return nil
	}
	return ps.metricsIFace.GetLoggerMetricsCollector()
}

func (ps *PlatformService) EnableLoggingMetrics() {
	collector := ps.LoggerMetricsCollector()
	if collector == nil {
		return
	}

	ps.logger.SetMetricsCollector(collector, mlog.DefaultMetricsUpdateFreqMillis)

	// logging config needs to be reloaded when metrics collector is added or changed.
	if err := ps.initLogging(); err != nil {
		mlog.Error("Error re-configuring logging for metrics")
		return
	}

	mlog.Debug("Logging metrics enabled")
}

// RemoveUnlicensedLogTargets removes any unlicensed log target types.
func (ps *PlatformService) RemoveUnlicensedLogTargets(license *model.License) {
	if license.HasAdvancedLogging() {
		// advanced logging enabled via license; no need to remove any targets
		return
	}

	timeoutCtx, cancelCtx := context.WithTimeout(context.Background(), time.Second*10)
	defer cancelCtx()

	if err := ps.logger.RemoveTargets(timeoutCtx, func(ti mlog.TargetInfo) bool {
		return ti.Type != "*targets.Writer" && ti.Type != "*targets.File"
	}); err != nil {
		mlog.Error("Failed to remove log targets", mlog.Err(err))
	}
}

// GetLogsSkipSend returns the newest page of the log lines this node keeps in memory that match
// logFilter, oldest first. The page is counted in lines before filtering.
func (ps *PlatformService) GetLogsSkipSend(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
	// Records still queued in the logger have not reached the ring yet
	_ = ps.Log().Flush()

	all := ps.logRing.Lines()
	search := newLogSearch(logFilter)
	fields := newLogFields(logFilter)

	lines := []string{}
	toSkip := page * perPage
	for i := len(all) - 1; i >= 0 && len(lines) < perPage; i-- {
		if toSkip > 0 {
			toSkip--
			continue
		}

		line := []byte(all[i])
		if search.rejectsRaw(line) || fields.rejectsRaw(line) {
			continue
		}

		// A line that isn't JSON, such as one cut at the ring's line size cap, has no level or
		// timestamp to filter on
		var entry *model.LogEntry
		if err := json.Unmarshal(line, &entry); err == nil && entry != nil &&
			(isLogFilteredByLevel(logFilter, entry) || isLogFilteredByDate(rctx, logFilter, entry)) {
			continue
		}
		if isLogFilteredByContent(search, fields, line) {
			continue
		}

		lines = append(lines, all[i])
	}

	slices.Reverse(lines)
	return lines, nil
}

// GetLogFile returns the log lines already committed to memory on this node as a log file,
// without flushing unrelated logger targets.
func (ps *PlatformService) GetLogFile(_ request.CTX) (*model.FileData, error) {
	return &model.FileData{
		Filename: config.LogFilename,
		Body:     ps.logRing.Bytes(),
	}, nil
}

// getLogRootPath returns the log root directory, checking the instance override
// first, then delegating to config.GetLogRootPath (env var / default).
func (ps *PlatformService) getLogRootPath() string {
	if ps.logRootPathOverride != "" {
		if abs, err := filepath.Abs(ps.logRootPathOverride); err == nil {
			return abs
		}
		return ps.logRootPathOverride
	}
	return config.GetLogRootPath()
}

// recordActiveManagedDirs adds cfg's managed directories and the config file's directory to those
// the server may still be using, and returns them all. None are removed: some changes apply only after a restart.
func (ps *PlatformService) recordActiveManagedDirs(cfg *model.Config) []string {
	ps.activeManagedDirsMut.Lock()
	defer ps.activeManagedDirsMut.Unlock()

	for _, dir := range append(config.ConfigurableManagedDirs(cfg), ps.configFileDirs()...) {
		if strings.TrimSpace(dir) != "" && !slices.Contains(ps.activeManagedDirs, dir) {
			ps.activeManagedDirs = append(ps.activeManagedDirs, dir)
		}
	}
	return slices.Clone(ps.activeManagedDirs)
}

// configFileDirs returns the directory of the file the config was loaded from, plus the directory
// of the file it resolves to when the config file is a symlink. It returns nil when the config is
// not file-backed.
func (ps *PlatformService) configFileDirs() []string {
	file, ok := strings.CutPrefix(ps.configStore.String(), "file://")
	if !ok {
		return nil
	}

	dirs := []string{filepath.Dir(file)}
	if resolved, err := filepath.EvalSymlinks(file); err == nil && filepath.Dir(resolved) != dirs[0] {
		dirs = append(dirs, filepath.Dir(resolved))
	}
	return dirs
}

// validateLogFilePath validates that a log file path is within the logging root directory.
// This prevents arbitrary file read/write vulnerabilities in logging configuration.
// The logging root is determined by MM_LOG_PATH environment variable or the default logs directory.
// Used to validate paths when reading logs via GetAdvancedLogs.
// The write side is covered separately by config.ValidateLogPaths, which validates every
// log and audit path in the config on save and before the logger is configured.
func (ps *PlatformService) validateLogFilePath(filePath string) error {
	loggingRoot := ps.getLogRootPath()

	return config.ValidateLogFilePath(filePath, loggingRoot)
}

func (ps *PlatformService) GetAdvancedLogs(rctx request.CTX) ([]*model.FileData, error) {
	var (
		rErr *multierror.Error
		ret  []*model.FileData
	)

	rctx.Logger().Debug("Advanced logs access requested")

	for name, loggingJSON := range map[string]json.RawMessage{
		"LogSettings.AdvancedLoggingJSON":               ps.Config().LogSettings.AdvancedLoggingJSON,
		"ExperimentalAuditSettings.AdvancedLoggingJSON": ps.Config().ExperimentalAuditSettings.AdvancedLoggingJSON,
	} {
		if utils.IsEmptyJSON(loggingJSON) {
			continue
		}

		cfg := make(mlog.LoggerConfiguration)
		err := json.Unmarshal(loggingJSON, &cfg)
		if err != nil {
			rErr = multierror.Append(rErr, errors.Wrapf(err, "error decoding advanced logging configuration %s", name))
			continue
		}

		for _, t := range cfg {
			if t.Type != "file" {
				continue
			}
			var fileOption struct {
				Filename string `json:"filename"`
			}
			if err := json.Unmarshal(t.Options, &fileOption); err != nil {
				rErr = multierror.Append(rErr, errors.Wrapf(err, "error decoding file target options in %s", name))
				continue
			}

			// Validate the file path to prevent arbitrary file reads
			if err := ps.validateLogFilePath(fileOption.Filename); err != nil {
				rctx.Logger().Error("Blocked attempt to read log file outside allowed root",
					mlog.String("path", fileOption.Filename),
					mlog.String("config_section", name),
					mlog.String("user_id", rctx.Session().UserId),
					mlog.Err(err))
				rErr = multierror.Append(rErr, errors.Wrapf(err, "log file path %s in %s is outside allowed logging directory", fileOption.Filename, name))
				continue
			}

			data, err := os.ReadFile(fileOption.Filename)
			if err != nil {
				rErr = multierror.Append(rErr, errors.Wrapf(err, "failed to read advanced log file at path %s in %s", fileOption.Filename, name))
				continue
			}

			fileName := path.Base(fileOption.Filename)
			ret = append(ret, &model.FileData{
				Filename: fileName,
				Body:     data,
			})
		}
	}

	return ret, rErr.ErrorOrNil()
}

func isLogFilteredByLevel(logFilter *model.LogFilter, entry *model.LogEntry) bool {
	logLevels := logFilter.LogLevels
	if len(logLevels) == 0 {
		return false
	}

	return !slices.Contains(logLevels, entry.Level)
}

// logEntryTimestamp returns when entry was logged, if its timestamp parses. Entries use mlog's
// layout, which writes UTC as "Z" rather than "+00:00".
func logEntryTimestamp(entry *model.LogEntry) (time.Time, bool) {
	timestamp, err := time.Parse(logr.DefTimestampFormat, entry.Timestamp)
	return timestamp, err == nil
}

func isLogFilteredByDate(rctx request.CTX, logFilter *model.LogFilter, entry *model.LogEntry) bool {
	if logFilter.DateFrom == "" && logFilter.DateTo == "" {
		return false
	}

	// Keep parsing aligned with LogFilter.IsValid via the shared layout constant.
	dateFrom, err := time.Parse(model.LogFilterDateLayout, logFilter.DateFrom)
	if err != nil {
		dateFrom = time.Time{}
	}
	dateTo, err := time.Parse(model.LogFilterDateLayout, logFilter.DateTo)
	if err != nil {
		dateTo = time.Now()
	}

	timestamp, ok := logEntryTimestamp(entry)
	if !ok {
		rctx.Logger().Debug("Cannot parse timestamp, skipping")
		return false
	}

	if timestamp.Equal(dateFrom) || timestamp.Equal(dateTo) {
		return false
	}
	if timestamp.After(dateFrom) && timestamp.Before(dateTo) {
		return false
	}

	return true
}

// logSearch is a LogFilter's search term, lowercased once for every line a query scans.
type logSearch struct {
	term []byte

	// The longest part of the term that the log encoders never escape. A line whose raw bytes
	// don't contain it can't contain the term in any value either.
	raw []byte
}

func newLogSearch(logFilter *model.LogFilter) *logSearch {
	if logFilter == nil || logFilter.Search == "" {
		return nil
	}

	term := strings.ToLower(logFilter.Search)
	var raw string
	for part := range strings.FieldsFuncSeq(term, func(r rune) bool {
		return r < 0x20 || strings.ContainsRune("\"\\<>&\u2028\u2029", r)
	}) {
		if len(part) > len(raw) {
			raw = part
		}
	}

	return &logSearch{term: []byte(term), raw: []byte(raw)}
}

// rejectsRaw reports whether the line's raw bytes show it can't contain the term.
func (s *logSearch) rejectsRaw(line []byte) bool {
	return s != nil && len(s.raw) > 0 && !containsFold(line, s.raw)
}

// containsFold reports whether b, lowercased, contains the lowercased term.
func containsFold(b, term []byte) bool {
	if !isASCII(b) {
		return bytes.Contains(bytes.ToLower(b), term)
	}

	// ASCII lowercases byte by byte, so comparing in place gives the same result without a copy
	for i := 0; i+len(term) <= len(b); i++ {
		j := 0
		for j < len(term) && toLowerASCII(b[i+j]) == term[j] {
			j++
		}
		if j == len(term) {
			return true
		}
	}
	return false
}

func isASCII(b []byte) bool {
	for _, c := range b {
		if c >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func toLowerASCII(c byte) byte {
	if 'A' <= c && c <= 'Z' {
		return c + ('a' - 'A')
	}
	return c
}

// logFields is a LogFilter's field filters, ready for every line a query scans.
type logFields struct {
	values map[string]model.StringSet

	// For each field, the bytes one of which a line that can match must contain: the field written
	// with each of its values, or only the field's name when a value or name could be escaped.
	raw [][][]byte
}

func newLogFields(logFilter *model.LogFilter) *logFields {
	if logFilter == nil || len(logFilter.Fields) == 0 {
		return nil
	}

	fields := &logFields{values: make(map[string]model.StringSet, len(logFilter.Fields))}
	for key, values := range logFilter.Fields {
		set := make(model.StringSet, len(values))
		for _, value := range values {
			set.Add(value)
		}
		fields.values[key] = set

		if !isUnescaped(key) {
			continue
		}
		prefix := `"` + key + `":`
		if !slices.ContainsFunc(values, func(v string) bool { return !isUnescaped(v) }) {
			// A value is written quoted when it's a string, and bare when it's a number or boolean
			var written [][]byte
			for _, value := range values {
				written = append(written, []byte(prefix+`"`+value+`"`), []byte(prefix+value))
			}
			fields.raw = append(fields.raw, written)
		} else {
			fields.raw = append(fields.raw, [][]byte{[]byte(prefix)})
		}
	}

	return fields
}

// isUnescaped reports whether the log encoders write s as is inside a JSON string.
func isUnescaped(s string) bool {
	return !strings.ContainsFunc(s, func(r rune) bool {
		return r < 0x20 || r >= utf8.RuneSelf || strings.ContainsRune("\"\\<>&", r)
	})
}

// rejectsRaw reports whether the line's raw bytes show it can't match one of the fields.
func (f *logFields) rejectsRaw(line []byte) bool {
	if f == nil {
		return false
	}
	for _, written := range f.raw {
		if !slices.ContainsFunc(written, func(w []byte) bool { return bytes.Contains(line, w) }) {
			return true
		}
	}
	return false
}

// rejects reports whether the entry lacks one of the fields, or has a value other than the given ones.
func (f *logFields) rejects(entry map[string]json.RawMessage) bool {
	if f == nil {
		return false
	}
	for key, values := range f.values {
		raw, ok := entry[key]
		if !ok || !values.Has(string(logValue(raw))) {
			return true
		}
	}
	return false
}

// isLogFilteredByContent reports whether the line fails the search or the field filters.
// The search must be found in a value other than level and timestamp, and every field must equal
// one of its values. Values that aren't strings are compared as their JSON.
func isLogFilteredByContent(search *logSearch, fields *logFields, line []byte) bool {
	if search == nil && fields == nil {
		return false
	}

	var entry map[string]json.RawMessage
	if err := json.Unmarshal(line, &entry); err != nil {
		return true
	}

	if fields.rejects(entry) {
		return true
	}

	if search == nil {
		return false
	}

	for key, raw := range entry {
		if key == "level" || key == "timestamp" {
			continue
		}
		if containsFold(logValue(raw), search.term) {
			return false
		}
	}

	return true
}

// logValue returns a decoded string value, or any other value as its JSON.
func logValue(raw json.RawMessage) []byte {
	var s string
	if len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &s) == nil {
		return []byte(s)
	}
	return raw
}
