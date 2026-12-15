// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	DefaultSchedulerInterval       = 15 * time.Second
	DefaultSchedulerBatchSize      = 50
	DefaultScheduleClaimStaleAfter = 5 * time.Minute
	MinScheduleInterval            = time.Duration(model.AgentScheduleMinIntervalSeconds) * time.Second
	BettermostScheduleTaskToolName = "bettermost_schedule_task"
	maxCronSearchYears             = 5
	cronGuardrailSampleSteps       = 24
)

var (
	ErrInvalidScheduleExpr      = errors.New("invalid schedule expression")
	ErrScheduleIntervalTooShort = errors.New("schedule interval must be at least 5 minutes")
	ErrScheduleLimitReached     = errors.New("maximum number of agent schedules reached for user")
	ErrScheduleChannelForbidden = errors.New("user does not have permission to run scheduled agent in channel")
	ErrInvalidScheduleBot            = errors.New("invalid agent bot for schedule")
	ErrScheduleAlreadyRunning        = errors.New("schedule already has an active run")
	ErrScheduleResumeCeilingExceeded = errors.New("cannot resume a schedule whose runtime_mode exceeds the initiating run's execution mode")
)

// CreateScheduleRequest describes a new recurring agent schedule.
type CreateScheduleRequest struct {
	BotUserID       string                 `json:"bot_user_id,omitempty"`
	ChannelID       string                 `json:"channel_id,omitempty"`
	Title           string                 `json:"title,omitempty"`
	Prompt          string                 `json:"prompt"`
	CronExpr        string                 `json:"cron_expr,omitempty"`
	IntervalSeconds int                    `json:"interval_seconds,omitempty"`
	Driver             model.AgentDriverKind  `json:"driver,omitempty"`
	ProviderInstanceID string                 `json:"provider_instance_id,omitempty"`
	Model              string                 `json:"model,omitempty"`
	Cwd             string                 `json:"cwd,omitempty"`
	RuntimeMode     model.AgentRuntimeMode `json:"runtime_mode,omitempty"`
	Enabled         *bool                  `json:"enabled,omitempty"`
}

// UpdateScheduleRequest patches an existing AgentSchedule.
type UpdateScheduleRequest struct {
	ChannelID       *string                 `json:"channel_id,omitempty"`
	Title           *string                 `json:"title,omitempty"`
	Prompt          *string                 `json:"prompt,omitempty"`
	CronExpr        *string                 `json:"cron_expr,omitempty"`
	IntervalSeconds *int                    `json:"interval_seconds,omitempty"`
	Driver             *model.AgentDriverKind  `json:"driver,omitempty"`
	ProviderInstanceID *string                 `json:"provider_instance_id,omitempty"`
	Model              *string                 `json:"model,omitempty"`
	Cwd             *string                 `json:"cwd,omitempty"`
	RuntimeMode     *model.AgentRuntimeMode `json:"runtime_mode,omitempty"`
	Enabled         *bool                   `json:"enabled,omitempty"`
}

// --- Lightweight Stdlib Cron & Interval Evaluator ---

type ScheduleSpec struct {
	interval time.Duration // > 0 for @every or interval_seconds

	minutes uint64 // bits 0..59
	hours   uint32 // bits 0..23
	dom     uint32 // bits 1..31
	months  uint16 // bits 1..12
	dow     uint8  // bits 0..6 (0 = Sunday)
	domWild bool
	dowWild bool
}

var cronMonthNames = map[string]int{
	"JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
	"JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}

var cronDowNames = map[string]int{
	"SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6,
}

// ParseScheduleSpec validates either a cron expression (5-field standard cron or
// @hourly/@daily/@midnight/@weekly/@monthly/@every <dur>) or intervalSeconds,
// enforcing the minimum 5-minute interval guardrail.
func ParseScheduleSpec(cronExpr string, intervalSeconds int) (*ScheduleSpec, error) {
	expr := strings.TrimSpace(cronExpr)
	if expr != "" && intervalSeconds > 0 {
		return nil, fmt.Errorf("%w: specify either cron_expr or interval_seconds, not both", ErrInvalidScheduleExpr)
	}
	if expr == "" && intervalSeconds <= 0 {
		return nil, fmt.Errorf("%w: cron_expr or interval_seconds is required", ErrInvalidScheduleExpr)
	}
	if intervalSeconds < 0 {
		return nil, fmt.Errorf("%w: interval_seconds must be positive", ErrInvalidScheduleExpr)
	}

	if intervalSeconds > 0 {
		d := time.Duration(intervalSeconds) * time.Second
		if d < MinScheduleInterval {
			return nil, ErrScheduleIntervalTooShort
		}
		return &ScheduleSpec{interval: d}, nil
	}

	// Shorthand expressions.
	lower := strings.ToLower(expr)
	switch {
	case lower == "@hourly":
		expr = "0 * * * *"
	case lower == "@daily" || lower == "@midnight":
		expr = "0 0 * * *"
	case lower == "@weekly":
		expr = "0 0 * * 0"
	case lower == "@monthly":
		expr = "0 0 1 * *"
	case strings.HasPrefix(lower, "@every "):
		durStr := strings.TrimSpace(expr[len("@every "):])
		d, err := time.ParseDuration(durStr)
		if err != nil || d <= 0 {
			return nil, fmt.Errorf("%w: invalid @every duration %q", ErrInvalidScheduleExpr, durStr)
		}
		if d < MinScheduleInterval {
			return nil, ErrScheduleIntervalTooShort
		}
		return &ScheduleSpec{interval: d}, nil
	case strings.HasPrefix(lower, "@"):
		return nil, fmt.Errorf("%w: unsupported descriptor %q", ErrInvalidScheduleExpr, expr)
	}

	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return nil, fmt.Errorf("%w: expected 5 cron fields, got %d", ErrInvalidScheduleExpr, len(fields))
	}

	minMask, _, err := parseCronField(fields[0], 0, 59, nil, false)
	if err != nil {
		return nil, fmt.Errorf("%w: minute field: %v", ErrInvalidScheduleExpr, err)
	}
	hourMask, _, err := parseCronField(fields[1], 0, 23, nil, false)
	if err != nil {
		return nil, fmt.Errorf("%w: hour field: %v", ErrInvalidScheduleExpr, err)
	}
	domMask, domWild, err := parseCronField(fields[2], 1, 31, nil, false)
	if err != nil {
		return nil, fmt.Errorf("%w: day-of-month field: %v", ErrInvalidScheduleExpr, err)
	}
	monthMask, _, err := parseCronField(fields[3], 1, 12, cronMonthNames, false)
	if err != nil {
		return nil, fmt.Errorf("%w: month field: %v", ErrInvalidScheduleExpr, err)
	}
	dowMask, dowWild, err := parseCronField(fields[4], 0, 7, cronDowNames, true)
	if err != nil {
		return nil, fmt.Errorf("%w: day-of-week field: %v", ErrInvalidScheduleExpr, err)
	}

	spec := &ScheduleSpec{
		minutes: minMask,
		hours:   uint32(hourMask),
		dom:     uint32(domMask),
		months:  uint16(monthMask),
		dow:     uint8(dowMask),
		domWild: domWild,
		dowWild: dowWild,
	}

	// Verify the expression produces at least one fire time AND respects the minimum interval guardrail.
	anchor := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	prev, err := spec.Next(anchor)
	if err != nil {
		return nil, fmt.Errorf("%w: expression never matches: %v", ErrInvalidScheduleExpr, err)
	}
	for i := 0; i < cronGuardrailSampleSteps; i++ {
		next, nextErr := spec.Next(prev)
		if nextErr != nil {
			break
		}
		if next.Sub(prev) < MinScheduleInterval {
			return nil, ErrScheduleIntervalTooShort
		}
		prev = next
	}

	return spec, nil
}

func parseCronField(field string, minVal, maxVal int, names map[string]int, wrapSevenToZero bool) (uint64, bool, error) {
	if field == "" {
		return 0, false, errors.New("empty field")
	}
	isWild := field == "*"
	var mask uint64

	parts := strings.Split(field, ",")
	for _, part := range parts {
		if part == "" {
			return 0, false, errors.New("empty list entry")
		}
		step := 1
		rangePart := part
		if idx := strings.IndexByte(part, '/'); idx >= 0 {
			rangePart = part[:idx]
			stepStr := part[idx+1:]
			parsedStep, err := strconv.Atoi(stepStr)
			if err != nil || parsedStep <= 0 {
				return 0, false, fmt.Errorf("invalid step %q", stepStr)
			}
			step = parsedStep
		}

		var start, end int
		switch {
		case rangePart == "*":
			start = minVal
			end = maxVal
			if wrapSevenToZero && end == 7 {
				end = 6
			}
		case strings.Contains(rangePart, "-"):
			bounds := strings.Split(rangePart, "-")
			if len(bounds) != 2 {
				return 0, false, fmt.Errorf("invalid range %q", rangePart)
			}
			var err error
			start, err = parseCronAtom(bounds[0], minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			end, err = parseCronAtom(bounds[1], minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			// Support weekday ranges ending on Sunday such as FRI-SUN or SAT-SUN (where SUN parses as 0).
			if wrapSevenToZero && end == 0 && start > 0 {
				end = 7
			}
			if start > end {
				return 0, false, fmt.Errorf("range start %d > end %d", start, end)
			}
		default:
			v, err := parseCronAtom(rangePart, minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			start = v
			if strings.Contains(part, "/") {
				end = maxVal
				if wrapSevenToZero && end == 7 {
					end = 6
				}
			} else {
				end = v
			}
		}

		for v := start; v <= end; v += step {
			bit := v
			if wrapSevenToZero && bit == 7 {
				bit = 0
			}
			mask |= 1 << uint(bit)
		}
	}

	if mask == 0 {
		return 0, false, errors.New("no values matched")
	}
	return mask, isWild, nil
}

func parseCronAtom(raw string, minVal, maxVal int, names map[string]int) (int, error) {
	upper := strings.ToUpper(strings.TrimSpace(raw))
	if names != nil {
		if v, ok := names[upper]; ok {
			return v, nil
		}
	}
	v, err := strconv.Atoi(upper)
	if err != nil {
		return 0, fmt.Errorf("invalid value %q", raw)
	}
	if v < minVal || v > maxVal {
		return 0, fmt.Errorf("value %d out of range [%d,%d]", v, minVal, maxVal)
	}
	return v, nil
}

// Next returns the next UTC execution timestamp strictly after `from`.
func (s *ScheduleSpec) Next(from time.Time) (time.Time, error) {
	base := from.UTC()
	if s.interval > 0 {
		return base.Add(s.interval), nil
	}

	// Start at the next whole UTC minute strictly after `base`.
	t := time.Date(base.Year(), base.Month(), base.Day(), base.Hour(), base.Minute(), 0, 0, time.UTC).Add(time.Minute)
	limitYear := base.Year() + maxCronSearchYears

	for t.Year() <= limitYear {
		// Match month.
		if (s.months & (1 << uint(t.Month()))) == 0 {
			t = time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, time.UTC)
			continue
		}
		// Match day (standard cron DOM/DOW semantics).
		if !s.dayMatches(t) {
			t = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, time.UTC)
			continue
		}
		// Match hour.
		if (s.hours & (1 << uint(t.Hour()))) == 0 {
			t = time.Date(t.Year(), t.Month(), t.Day(), t.Hour()+1, 0, 0, 0, time.UTC)
			continue
		}
		// Match minute.
		if (s.minutes & (1 << uint(t.Minute()))) == 0 {
			t = t.Add(time.Minute)
			continue
		}
		return t, nil
	}
	return time.Time{}, fmt.Errorf("%w: no matching time within %d years", ErrInvalidScheduleExpr, maxCronSearchYears)
}

func (s *ScheduleSpec) dayMatches(t time.Time) bool {
	domMatch := (s.dom & (1 << uint(t.Day()))) != 0
	dowMatch := (s.dow & (1 << uint(t.Weekday()))) != 0
	if s.domWild && s.dowWild {
		return true
	}
	if s.domWild {
		return dowMatch
	}
	if s.dowWild {
		return domMatch
	}
	return domMatch || dowMatch
}

// ComputeNextScheduleRun parses the schedule timing and computes the next run time strictly after `from`.
func ComputeNextScheduleRun(cronExpr string, intervalSeconds int, from time.Time) (time.Time, error) {
	spec, err := ParseScheduleSpec(cronExpr, intervalSeconds)
	if err != nil {
		return time.Time{}, err
	}
	return spec.Next(from)
}

// --- Background Scheduler Loop ---

type SchedulerConfig struct {
	Store     store.AgentHarnessStore
	ExecuteFn func(rctx request.CTX, schedule *model.AgentSchedule) (*model.AgentRun, error)
	IsEnabled func() bool
	Logger    mlog.LoggerIFace
	Interval  time.Duration
	BatchSize int
	Now       func() time.Time
}

// Scheduler polls for due AgentSchedules, atomically claims and advances next_run_at in Postgres
// (preventing HA double-fires), and dispatches each run strictly in its owning user's environment.
type Scheduler struct {
	store     store.AgentHarnessStore
	executeFn func(rctx request.CTX, schedule *model.AgentSchedule) (*model.AgentRun, error)
	isEnabled func() bool
	logger    mlog.LoggerIFace
	interval  time.Duration
	batchSize int
	now       func() time.Time

	mu       sync.Mutex
	running  bool
	cancel   context.CancelFunc
	wg       sync.WaitGroup
	inFlight map[string]struct{}
}

func NewScheduler(cfg SchedulerConfig) *Scheduler {
	interval := cfg.Interval
	if interval <= 0 {
		interval = DefaultSchedulerInterval
	}
	batchSize := cfg.BatchSize
	if batchSize <= 0 {
		batchSize = DefaultSchedulerBatchSize
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	isEnabled := cfg.IsEnabled
	if isEnabled == nil {
		isEnabled = func() bool { return true }
	}
	return &Scheduler{
		store:     cfg.Store,
		executeFn: cfg.ExecuteFn,
		isEnabled: isEnabled,
		logger:    cfg.Logger,
		interval:  interval,
		batchSize: batchSize,
		now:       nowFn,
		inFlight:  make(map[string]struct{}),
	}
}

// Start launches the background scheduler loop. Calling Start more than once is a no-op.
func (s *Scheduler) Start() {
	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.running = true
	s.cancel = cancel
	s.wg.Add(1)
	s.mu.Unlock()

	go s.loop(ctx)
}

// Stop cancels the background loop and waits for it to exit cleanly. Safe to call multiple times.
func (s *Scheduler) Stop() {
	s.mu.Lock()
	if !s.running {
		s.mu.Unlock()
		return
	}
	cancel := s.cancel
	s.running = false
	s.cancel = nil
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	s.wg.Wait()
}

// IsRunning reports whether the scheduler loop is currently active.
func (s *Scheduler) IsRunning() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running
}

func (s *Scheduler) loop(ctx context.Context) {
	defer s.wg.Done()

	ticker := time.NewTicker(s.interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := s.RunOnce(ctx); err != nil && !errors.Is(err, context.Canceled) {
				if s.logger != nil {
					s.logger.Warn("Agent scheduler sweep failed", mlog.Err(err))
				}
			}
		}
	}
}

// RunOnce scans due schedules, atomically claims each one via Compare-And-Swap on next_run_at,
// and dispatches it. Safe to invoke directly in unit tests.
func (s *Scheduler) RunOnce(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.isEnabled != nil && !s.isEnabled() {
		return nil
	}
	if s.store == nil || s.executeFn == nil {
		return nil
	}

	rctx := store.RequestContextWithMaster(request.EmptyContext(s.logger).WithContext(ctx))
	nowTime := s.now().UTC()
	nowMillis := nowTime.UnixMilli()

	due, err := s.store.ListDueSchedules(rctx, nowMillis, s.batchSize)
	if err != nil {
		return err
	}

	var errs []error
	for _, sched := range due {
		if err := ctx.Err(); err != nil {
			return err
		}
		if s.isEnabled != nil && !s.isEnabled() {
			return nil
		}
		if sched == nil {
			continue
		}

		if procErr := s.processDueSchedule(rctx, sched, nowTime, nowMillis); procErr != nil {
			errs = append(errs, procErr)
		}
	}

	return errors.Join(errs...)
}

func (s *Scheduler) tryAcquireInFlight(scheduleID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inFlight == nil {
		s.inFlight = make(map[string]struct{})
	}
	if _, busy := s.inFlight[scheduleID]; busy {
		return false
	}
	s.inFlight[scheduleID] = struct{}{}
	return true
}

func (s *Scheduler) releaseInFlight(scheduleID string) {
	s.mu.Lock()
	delete(s.inFlight, scheduleID)
	s.mu.Unlock()
}

type scheduleExecutionClaim struct {
	ScheduleID string
	ClaimToken string
}

type scheduleExecutionClaimKey struct{}

func withScheduleExecutionClaim(rctx request.CTX, scheduleID string, claimToken string) request.CTX {
	if rctx == nil || scheduleID == "" || claimToken == "" {
		return rctx
	}
	return rctx.WithContext(context.WithValue(rctx.Context(), scheduleExecutionClaimKey{}, scheduleExecutionClaim{
		ScheduleID: scheduleID,
		ClaimToken: claimToken,
	}))
}

func scheduleExecutionClaimFromCtx(rctx request.CTX) scheduleExecutionClaim {
	if rctx == nil || rctx.Context() == nil {
		return scheduleExecutionClaim{}
	}
	v, _ := rctx.Context().Value(scheduleExecutionClaimKey{}).(scheduleExecutionClaim)
	return v
}

func (s *Scheduler) processDueSchedule(rctx request.CTX, sched *model.AgentSchedule, nowTime time.Time, nowMillis int64) error {
	if !s.tryAcquireInFlight(sched.Id) {
		return nil
	}
	defer s.releaseInFlight(sched.Id)

	// Anchor next-run calculation at max(nowTime, sched.NextRunAt) so minor clock skew
	// never computes a next_run_at <= expectedNextRunAt and triggers a duplicate fire,
	// while missed runs after downtime coalesce into a single execution + future next_run_at.
	anchor := nowTime
	if sched.NextRunAt > 0 {
		if scheduledAt := time.UnixMilli(sched.NextRunAt).UTC(); scheduledAt.After(anchor) {
			anchor = scheduledAt
		}
	}

	nextTime, nextErr := ComputeNextScheduleRun(sched.CronExpr, sched.IntervalSeconds, anchor)
	var nextMillis int64
	if nextErr == nil {
		nextMillis = nextTime.UnixMilli()
		if nextMillis <= sched.NextRunAt {
			if bumped, bumpErr := ComputeNextScheduleRun(sched.CronExpr, sched.IntervalSeconds, time.UnixMilli(sched.NextRunAt).UTC()); bumpErr == nil {
				nextMillis = bumped.UnixMilli()
			}
		}
	}

	// Atomic CAS claim on next_run_at so clustered nodes never double-fire the same tick!
	claimed, claimErr := s.store.ClaimDueSchedule(rctx, sched.Id, sched.NextRunAt, nextMillis, nowMillis)
	if claimErr != nil {
		if s.logger != nil {
			s.logger.Warn("Failed to claim due agent schedule",
				mlog.String("schedule_id", sched.Id),
				mlog.Err(claimErr),
			)
		}
		return claimErr
	}
	if !claimed {
		return nil
	}

	if nextErr != nil {
		_ = s.store.RecordScheduleRunResult(rctx, sched.Id, nowMillis, "", "invalid schedule expression")
		return nil
	}

	// Atomically claim execution across both scheduler ticks and manual TriggerScheduleNow calls
	// BEFORE creating any channel post or starting a run.
	claimToken := model.NewId()
	execClaimed, execClaimErr := s.store.ClaimScheduleExecution(
		rctx,
		sched.Id,
		claimToken,
		nowMillis,
		DefaultScheduleClaimStaleAfter.Milliseconds(),
	)
	if execClaimErr != nil {
		if s.logger != nil {
			s.logger.Warn("Failed to acquire atomic execution claim for agent schedule",
				mlog.String("schedule_id", sched.Id),
				mlog.Err(execClaimErr),
			)
		}
		return execClaimErr
	}
	if !execClaimed {
		if s.logger != nil {
			s.logger.Info("Skipping scheduled agent run because schedule is already claimed or has an active run",
				mlog.String("schedule_id", sched.Id),
				mlog.String("last_run_id", sched.LastRunId),
			)
		}
		return nil
	}

	releaseRunID := sched.LastRunId
	releaseErrStr := "schedule execution interrupted"
	defer func() {
		if relErr := s.store.ReleaseScheduleClaim(rctx, sched.Id, claimToken, nowMillis, releaseRunID, releaseErrStr); relErr != nil && s.logger != nil {
			s.logger.Warn("Failed to release schedule execution claim",
				mlog.String("schedule_id", sched.Id),
				mlog.Err(relErr),
			)
		}
	}()

	execCtx := withScheduleExecutionClaim(rctx, sched.Id, claimToken)
	run, execErr := s.executeFn(execCtx, sched)
	if execErr != nil {
		if s.logger != nil {
			s.logger.Warn("Scheduled agent run failed",
				mlog.String("schedule_id", sched.Id),
				mlog.String("user_id", sched.UserId),
				mlog.Err(execErr),
			)
		}
		releaseErrStr = sanitizeScheduleError(execErr)
		return nil
	}

	releaseErrStr = ""
	if run != nil {
		releaseRunID = run.Id
	}
	return nil
}

func sanitizeScheduleError(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, ErrScheduleChannelForbidden):
		return "channel access denied"
	case errors.Is(err, ErrInvalidScheduleBot):
		return "agent bot unavailable"
	case errors.Is(err, ErrScheduleAlreadyRunning):
		return "previous run is still active"
	case errors.Is(err, ErrRunnerNotConnected):
		return "runner not connected"
	case errors.Is(err, ErrProvisionerMismatch):
		return "environment provisioner mismatch"
	default:
		msg := strings.TrimSpace(err.Error())
		if utf8.RuneCountInString(msg) > model.AgentScheduleLastErrorMaxRunes {
			msg = string([]rune(msg)[:model.AgentScheduleLastErrorMaxRunes])
		}
		return msg
	}
}

// --- Orchestrator Schedule CRUD & Execution Methods ---

func (o *Orchestrator) ListSchedules(rctx request.CTX, userID string) ([]*model.AgentSchedule, error) {
	return o.store.ListSchedulesByUser(rctx, userID)
}

func (o *Orchestrator) GetSchedule(rctx request.CTX, scheduleID string) (*model.AgentSchedule, error) {
	return o.store.GetSchedule(rctx, scheduleID)
}

func (o *Orchestrator) CreateSchedule(rctx request.CTX, userID string, req CreateScheduleRequest) (*model.AgentSchedule, error) {
	masterCtx := store.RequestContextWithMaster(rctx)

	count, err := o.store.CountSchedulesByUser(masterCtx, userID)
	if err != nil {
		return nil, err
	}
	if count >= model.AgentScheduleMaxPerUser {
		return nil, ErrScheduleLimitReached
	}

	bot, err := o.EnsureSystemAgentBot(masterCtx)
	if err != nil {
		return nil, err
	}
	botUserID := strings.TrimSpace(req.BotUserID)
	if botUserID == "" {
		botUserID = bot.UserId
	} else if botUserID != bot.UserId {
		return nil, ErrInvalidScheduleBot
	}

	channelID := strings.TrimSpace(req.ChannelID)
	if channelID != "" {
		allowed, permErr := o.host.CanUserInvokeChannelAgent(masterCtx, userID, channelID)
		if permErr != nil {
			return nil, permErr
		}
		if !allowed {
			return nil, ErrScheduleChannelForbidden
		}
	}

	cwd := strings.TrimSpace(req.Cwd)
	if cwd != "" && isManagedProvisionerKind(o.provisioner.Kind()) {
		validated, valErr := ValidateWorkspaceRoot(cwd)
		if valErr != nil {
			return nil, valErr
		}
		cwd = validated
	}

	spec, err := ParseScheduleSpec(req.CronExpr, req.IntervalSeconds)
	if err != nil {
		return nil, err
	}

	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}

	var nextRunAt int64
	if enabled {
		nextTime, nextErr := spec.Next(time.Now().UTC())
		if nextErr != nil {
			return nil, nextErr
		}
		nextRunAt = nextTime.UnixMilli()
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = deriveFallbackTitle(req.Prompt)
	}

	driver := req.Driver
	providerInstanceID := strings.TrimSpace(req.ProviderInstanceID)
	if providerInstanceID != "" {
		if env, envErr := o.GetUserEnvironment(masterCtx, userID); envErr == nil && env != nil {
			if resolvedProv, provErr := o.validateProviderForSelection(masterCtx, env.Id, providerInstanceID, driver, false); provErr == nil && resolvedProv != nil {
				providerInstanceID = resolvedProv.Id
				if driver == "" {
					driver = resolvedProv.DriverKind
				}
			}
		}
	}

	sched := &model.AgentSchedule{
		UserId:             userID,
		BotUserId:          botUserID,
		ChannelId:          channelID,
		Title:              title,
		Prompt:             strings.TrimSpace(req.Prompt),
		CronExpr:           strings.TrimSpace(req.CronExpr),
		IntervalSeconds:    req.IntervalSeconds,
		NextRunAt:          nextRunAt,
		Driver:             driver,
		ProviderInstanceId: providerInstanceID,
		Model:              strings.TrimSpace(req.Model),
		Cwd:                cwd,
		RuntimeMode:        req.RuntimeMode,
		Enabled:            enabled,
	}

	return o.store.SaveSchedule(masterCtx, sched)
}

func (o *Orchestrator) UpdateSchedule(rctx request.CTX, scheduleID string, patch UpdateScheduleRequest) (*model.AgentSchedule, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	existing, err := o.store.GetSchedule(masterCtx, scheduleID)
	if err != nil {
		return nil, err
	}

	timingChanged := false
	enabledChanged := false

	if patch.ChannelID != nil {
		chID := strings.TrimSpace(*patch.ChannelID)
		if chID != "" && chID != existing.ChannelId {
			allowed, permErr := o.host.CanUserInvokeChannelAgent(masterCtx, existing.UserId, chID)
			if permErr != nil {
				return nil, permErr
			}
			if !allowed {
				return nil, ErrScheduleChannelForbidden
			}
		}
		existing.ChannelId = chID
	}
	if patch.Title != nil {
		existing.Title = strings.TrimSpace(*patch.Title)
	}
	if patch.Prompt != nil {
		existing.Prompt = strings.TrimSpace(*patch.Prompt)
	}
	if patch.CronExpr != nil {
		existing.CronExpr = strings.TrimSpace(*patch.CronExpr)
		if existing.CronExpr != "" && patch.IntervalSeconds == nil {
			existing.IntervalSeconds = 0
		}
		timingChanged = true
	}
	if patch.IntervalSeconds != nil {
		existing.IntervalSeconds = *patch.IntervalSeconds
		if existing.IntervalSeconds > 0 && patch.CronExpr == nil {
			existing.CronExpr = ""
		}
		timingChanged = true
	}
	if patch.Driver != nil {
		if *patch.Driver != existing.Driver && patch.ProviderInstanceID == nil {
			existing.ProviderInstanceId = ""
		}
		existing.Driver = *patch.Driver
	}
	if patch.ProviderInstanceID != nil {
		existing.ProviderInstanceId = strings.TrimSpace(*patch.ProviderInstanceID)
	}
	if patch.Model != nil {
		existing.Model = strings.TrimSpace(*patch.Model)
	}
	if patch.Cwd != nil {
		cwd := strings.TrimSpace(*patch.Cwd)
		if cwd != "" && isManagedProvisionerKind(o.provisioner.Kind()) {
			validated, valErr := ValidateWorkspaceRoot(cwd)
			if valErr != nil {
				return nil, valErr
			}
			cwd = validated
		}
		existing.Cwd = cwd
	}
	if patch.RuntimeMode != nil {
		existing.RuntimeMode = *patch.RuntimeMode
	}
	if patch.Enabled != nil && *patch.Enabled != existing.Enabled {
		existing.Enabled = *patch.Enabled
		enabledChanged = true
	}

	spec, err := ParseScheduleSpec(existing.CronExpr, existing.IntervalSeconds)
	if err != nil {
		return nil, err
	}

	if !existing.Enabled {
		existing.NextRunAt = 0
	} else if timingChanged || enabledChanged || existing.NextRunAt <= 0 {
		nextTime, nextErr := spec.Next(time.Now().UTC())
		if nextErr != nil {
			return nil, nextErr
		}
		existing.NextRunAt = nextTime.UnixMilli()
		existing.LastError = ""
	}

	return o.store.UpdateSchedule(masterCtx, existing)
}

func allowedRuntimeModesForCeiling(ceilingRank int) []model.AgentRuntimeMode {
	switch {
	case ceilingRank >= 4:
		return []model.AgentRuntimeMode{
			model.AgentRuntimeModeApprovalRequired,
			model.AgentRuntimeModeAutoAcceptEdits,
			model.AgentRuntimeModeAuto,
			model.AgentRuntimeModeFullAccess,
			"",
		}
	case ceilingRank == 3:
		return []model.AgentRuntimeMode{
			model.AgentRuntimeModeApprovalRequired,
			model.AgentRuntimeModeAutoAcceptEdits,
			model.AgentRuntimeModeAuto,
		}
	case ceilingRank == 2:
		return []model.AgentRuntimeMode{
			model.AgentRuntimeModeApprovalRequired,
			model.AgentRuntimeModeAutoAcceptEdits,
		}
	default:
		return []model.AgentRuntimeMode{
			model.AgentRuntimeModeApprovalRequired,
		}
	}
}

// ResumeScheduleWithCeiling atomically enables a schedule iff it belongs to ownerUserID and its
// persisted runtime_mode does not exceed ceilingRank at the moment of the database UPDATE.
func (o *Orchestrator) ResumeScheduleWithCeiling(rctx request.CTX, scheduleID string, ownerUserID string, ceilingRank int) (*model.AgentSchedule, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	existing, err := o.store.GetSchedule(masterCtx, scheduleID)
	if err != nil {
		return nil, err
	}
	if existing == nil || existing.UserId != ownerUserID {
		return nil, ErrScheduleChannelForbidden
	}

	spec, err := ParseScheduleSpec(existing.CronExpr, existing.IntervalSeconds)
	if err != nil {
		return nil, err
	}
	nextTime, err := spec.Next(time.Now().UTC())
	if err != nil {
		return nil, err
	}

	allowedModes := allowedRuntimeModesForCeiling(ceilingRank)
	updated, ok, err := o.store.ResumeScheduleWithAllowedRuntimeModes(
		masterCtx,
		scheduleID,
		ownerUserID,
		allowedModes,
		nextTime.UnixMilli(),
		model.GetMillis(),
	)
	if err != nil {
		return nil, err
	}
	if !ok || updated == nil {
		// Re-check whether the schedule was deleted/not-found vs blocked by runtime_mode ceiling.
		latest, getErr := o.store.GetSchedule(masterCtx, scheduleID)
		if getErr != nil {
			return nil, getErr
		}
		if latest == nil || latest.UserId != ownerUserID {
			return nil, ErrScheduleChannelForbidden
		}
		return nil, ErrScheduleResumeCeilingExceeded
	}
	return updated, nil
}

func (o *Orchestrator) DeleteSchedule(rctx request.CTX, scheduleID string) error {
	return o.store.DeleteSchedule(store.RequestContextWithMaster(rctx), scheduleID, model.GetMillis())
}

// ExecuteSchedule runs a scheduled prompt strictly inside schedule.UserId's own personal environment.
func (o *Orchestrator) ExecuteSchedule(rctx request.CTX, schedule *model.AgentSchedule) (*model.AgentRun, error) {
	if schedule == nil {
		return nil, store.NewErrInvalidInput("AgentSchedule", "schedule", nil)
	}
	masterCtx := store.RequestContextWithMaster(rctx)

	// Fail closed: owning user must exist, be active, not be a bot, and have AI Agents access.
	owner, uErr := o.host.GetUser(masterCtx, schedule.UserId)
	if uErr != nil || owner == nil || owner.IsBot || owner.DeleteAt != 0 || !o.isUserAllowed(masterCtx, schedule.UserId) {
		return nil, ErrScheduleChannelForbidden
	}

	bot, err := o.EnsureSystemAgentBot(masterCtx)
	if err != nil {
		return nil, err
	}
	if schedule.BotUserId != "" && schedule.BotUserId != bot.UserId {
		return nil, ErrInvalidScheduleBot
	}

	var targetChannelID string
	if schedule.ChannelId == "" {
		dmChannel, dmErr := o.host.GetOrCreateDirectChannel(masterCtx, schedule.UserId, bot.UserId)
		if dmErr != nil {
			return nil, dmErr
		}
		targetChannelID = dmChannel.Id
	} else {
		// Re-verify channel membership & read/write permissions at fire time!
		allowed, permErr := o.host.CanUserInvokeChannelAgent(masterCtx, schedule.UserId, schedule.ChannelId)
		if permErr != nil {
			return nil, permErr
		}
		if !allowed {
			return nil, ErrScheduleChannelForbidden
		}
		targetChannelID = schedule.ChannelId
	}

	// Strict per-user tenant isolation: always execute in schedule.UserId's own personal environment.
	env, err := o.GetUserEnvironment(masterCtx, schedule.UserId)
	if err != nil {
		return nil, err
	}

	rootMsg := strings.TrimSpace(schedule.Prompt)
	if strings.TrimSpace(schedule.Title) != "" {
		rootMsg = fmt.Sprintf("**[Scheduled: %s]**\n%s", strings.TrimSpace(schedule.Title), rootMsg)
	}
	rootPost, err := o.host.CreatePost(masterCtx, &model.Post{
		UserId:    schedule.UserId,
		ChannelId: targetChannelID,
		Message:   rootMsg,
	})
	if err != nil {
		return nil, err
	}

	driver := schedule.Driver
	providerInstanceID := strings.TrimSpace(schedule.ProviderInstanceId)
	if providerInstanceID != "" {
		if resolvedProv, provErr := o.validateProviderForSelection(masterCtx, env.Id, providerInstanceID, driver, false); provErr != nil {
			return nil, provErr
		} else if resolvedProv != nil {
			providerInstanceID = resolvedProv.Id
			driver = resolvedProv.DriverKind
		}
	}
	if driver == "" {
		driver = o.defaultDriver()
	}
	runtimeMode := schedule.RuntimeMode
	if runtimeMode == "" {
		runtimeMode = o.defaultRuntimeMode()
	}
	cwd := strings.TrimSpace(schedule.Cwd)
	if cwd == "" {
		cwd = env.WorkspaceRoot
	}
	title := strings.TrimSpace(schedule.Title)
	titleSource := model.AgentTitleSourceUser
	if title == "" {
		title = deriveFallbackTitle(schedule.Prompt)
		titleSource = model.AgentTitleSourceFallback
	}

	thread, err := o.store.SaveThread(masterCtx, &model.AgentThread{
		OwnerUserId:        schedule.UserId,
		EnvironmentId:      env.Id,
		ChannelId:          targetChannelID,
		RootPostId:         rootPost.Id,
		BotUserId:          bot.UserId,
		Title:              title,
		TitleSource:        titleSource,
		DriverKind:         driver,
		ProviderInstanceId: providerInstanceID,
		Model:              schedule.Model,
		RuntimeMode:        runtimeMode,
		InteractionMode:    model.AgentInteractionModeDefault,
		Cwd:                cwd,
	})
	if err != nil {
		return nil, err
	}
	o.projector.PublishThreadUpdated(schedule.UserId, thread, "created")

	claim := scheduleExecutionClaimFromCtx(masterCtx)
	run, err := o.StartTurn(masterCtx, thread.Id, StartTurnRequest{
		Prompt:             schedule.Prompt,
		DriverKind:         driver,
		ProviderInstanceID: providerInstanceID,
		Model:              schedule.Model,
		RuntimeMode:        runtimeMode,
		TriggerPostID:      rootPost.Id,
		PreallocatedRunID:  claim.ClaimToken,
		ScheduleID:         claim.ScheduleID,
		ScheduleClaimToken: claim.ClaimToken,
	})
	if err != nil {
		return nil, err
	}
	return run, nil
}

// TriggerScheduleNow immediately dispatches a manual run of a schedule and records its outcome.
func (o *Orchestrator) TriggerScheduleNow(rctx request.CTX, scheduleID string) (*model.AgentRun, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	sched, err := o.store.GetSchedule(masterCtx, scheduleID)
	if err != nil {
		return nil, err
	}

	now := model.GetMillis()
	claimToken := model.NewId()
	claimed, claimErr := o.store.ClaimScheduleExecution(
		masterCtx,
		sched.Id,
		claimToken,
		now,
		DefaultScheduleClaimStaleAfter.Milliseconds(),
	)
	if claimErr != nil {
		return nil, claimErr
	}
	if !claimed {
		return nil, ErrScheduleAlreadyRunning
	}

	releaseRunID := sched.LastRunId
	releaseErrStr := "schedule execution interrupted"
	defer func() {
		if relErr := o.store.ReleaseScheduleClaim(masterCtx, sched.Id, claimToken, now, releaseRunID, releaseErrStr); relErr != nil {
			if o.host != nil && o.host.Logger() != nil {
				o.host.Logger().Warn("Failed to release manual schedule execution claim",
					mlog.String("schedule_id", sched.Id),
					mlog.String("claim_token", claimToken),
					mlog.String("run_id", releaseRunID),
					mlog.Err(relErr),
				)
			}
		}
	}()

	execCtx := withScheduleExecutionClaim(masterCtx, sched.Id, claimToken)
	run, execErr := o.ExecuteSchedule(execCtx, sched)
	if execErr != nil {
		releaseErrStr = sanitizeScheduleError(execErr)
		return nil, execErr
	}

	releaseErrStr = ""
	if run != nil {
		releaseRunID = run.Id
	}
	return run, nil
}

// --- Conversational MCP Schedule Tool Helper (Strictly Time-Based, No Webhooks) ---

// ScheduleToolBackend is the minimal subset of *Orchestrator needed by HandleScheduleTaskTool.
type ScheduleToolBackend interface {
	ListSchedules(rctx request.CTX, userID string) ([]*model.AgentSchedule, error)
	GetSchedule(rctx request.CTX, scheduleID string) (*model.AgentSchedule, error)
	CreateSchedule(rctx request.CTX, userID string, req CreateScheduleRequest) (*model.AgentSchedule, error)
	UpdateSchedule(rctx request.CTX, scheduleID string, patch UpdateScheduleRequest) (*model.AgentSchedule, error)
	ResumeScheduleWithCeiling(rctx request.CTX, scheduleID string, ownerUserID string, ceilingRank int) (*model.AgentSchedule, error)
	DeleteSchedule(rctx request.CTX, scheduleID string) error
}

// MCPScheduleSummary is a clean, user-scoped schedule summary returned by bettermost_schedule_task.
type MCPScheduleSummary struct {
	ID              string                 `json:"id"`
	Title           string                 `json:"title"`
	Prompt          string                 `json:"prompt"`
	CronExpr        string                 `json:"cron_expr,omitempty"`
	IntervalSeconds int                    `json:"interval_seconds,omitempty"`
	ChannelID       string                 `json:"channel_id,omitempty"`
	Driver             model.AgentDriverKind  `json:"driver,omitempty"`
	ProviderInstanceID string                 `json:"provider_instance_id,omitempty"`
	Model              string                 `json:"model,omitempty"`
	RuntimeMode     model.AgentRuntimeMode `json:"runtime_mode,omitempty"`
	Enabled         bool                   `json:"enabled"`
	NextRunAt       int64                  `json:"next_run_at"`
	LastRunAt       int64                  `json:"last_run_at"`
	LastError       string                 `json:"last_error,omitempty"`
}

func toMCPScheduleSummary(s *model.AgentSchedule) MCPScheduleSummary {
	if s == nil {
		return MCPScheduleSummary{}
	}
	return MCPScheduleSummary{
		ID:              s.Id,
		Title:           s.Title,
		Prompt:          s.Prompt,
		CronExpr:        s.CronExpr,
		IntervalSeconds: s.IntervalSeconds,
		ChannelID:       s.ChannelId,
		Driver:          s.Driver,
		Model:           s.Model,
		RuntimeMode:     s.RuntimeMode,
		Enabled:         s.Enabled,
		NextRunAt:       s.NextRunAt,
		LastRunAt:       s.LastRunAt,
		LastError:       s.LastError,
	}
}

// ScheduleTaskMCPToolDefinition returns the MCP tool schema for managing recurring time-based
// schedules conversationally. Strictly excludes webhook and raw cwd parameters.
func ScheduleTaskMCPToolDefinition() mcpToolDefinition {
	return mcpToolDefinition{
		Name:        BettermostScheduleTaskToolName,
		Description: "Create, list, pause, resume, or delete recurring time-based agent schedules owned by the current user (e.g., daily digests or weekly summaries). Strictly time-based schedules only.",
		InputSchema: map[string]any{
			"type":     "object",
			"required": []string{"action"},
			"properties": map[string]any{
				"action": map[string]any{
					"type":        "string",
					"enum":        []string{"list", "create", "pause", "resume", "delete"},
					"description": "Operation to perform on the current user's schedules.",
				},
				"schedule_id": map[string]any{
					"type":        "string",
					"description": "Schedule ID (required for pause, resume, and delete).",
				},
				"title": map[string]any{
					"type":        "string",
					"description": "Short human-friendly schedule title (for create).",
				},
				"prompt": map[string]any{
					"type":        "string",
					"description": "Prompt instructions the agent will run on each scheduled execution (required for create).",
				},
				"cron_expr": map[string]any{
					"type":        "string",
					"description": "5-field UTC cron expression (e.g., '0 9 * * 1-5' for weekdays at 09:00 UTC, '0 9 * * 1' for Mondays at 09:00 UTC). Mutually exclusive with interval_seconds.",
				},
				"interval_seconds": map[string]any{
					"type":        "integer",
					"minimum":     model.AgentScheduleMinIntervalSeconds,
					"description": "Recurring interval in seconds (minimum 300, e.g., 3600 for hourly, 14400 for every 4 hours). Mutually exclusive with cron_expr.",
				},
				"channel_id": map[string]any{
					"type":        "string",
					"description": "Optional Mattermost channel ID to post results to (defaults to a DM with the user).",
				},
				"driver": map[string]any{
					"type":        "string",
					"enum":        []string{"claude", "codex", "opencode"},
					"description": "Optional AI provider driver override.",
				},
				"model": map[string]any{
					"type":        "string",
					"description": "Optional model ID override.",
				},
				"runtime_mode": map[string]any{
					"type":        "string",
					"enum":        []string{"approval-required", "auto-accept-edits", "auto", "full-access"},
					"description": "Optional execution mode override.",
				},
			},
		},
	}
}

func runtimeModePrivilegeRank(mode model.AgentRuntimeMode) (int, bool) {
	switch mode {
	case model.AgentRuntimeModeApprovalRequired:
		return 1, true
	case model.AgentRuntimeModeAutoAcceptEdits:
		return 2, true
	case model.AgentRuntimeModeAuto:
		return 3, true
	case model.AgentRuntimeModeFullAccess:
		return 4, true
	default:
		return 0, false
	}
}

func resolveInitiatingRuntimeModeCeiling(verified *VerifiedRunToken) (model.AgentRuntimeMode, int) {
	// Always enforce the immutable HMAC-signed launch mode embedded in the per-run token claims,
	// never the mutable thread row (which can be edited mid-run to raise privileges).
	if verified != nil && verified.Claims != nil {
		if rank, ok := runtimeModePrivilegeRank(verified.Claims.RuntimeMode); ok {
			return verified.Claims.RuntimeMode, rank
		}
	}
	// Fail closed when the initiating run's signed runtime_mode claim is absent.
	return model.AgentRuntimeModeApprovalRequired, 1
}

// HandleScheduleTaskTool handles MCP `bettermost_schedule_task` invocations strictly scoped to
// verified.Claims.OwnerUserID. Never exposes webhook fields or arbitrary cwd overrides.
func HandleScheduleTaskTool(
	rctx request.CTX,
	backend ScheduleToolBackend,
	verified *VerifiedRunToken,
	rawArgs json.RawMessage,
) mcpToolCallResult {
	if backend == nil || verified == nil || verified.Claims == nil || strings.TrimSpace(verified.Claims.OwnerUserID) == "" {
		return mcpToolErrorResult("schedule management is unavailable")
	}

	if len(rawArgs) == 0 || string(rawArgs) == "null" {
		rawArgs = json.RawMessage(`{}`)
	}

	var args struct {
		Action          string                 `json:"action"`
		ScheduleID      string                 `json:"schedule_id"`
		Title           string                 `json:"title"`
		Prompt          string                 `json:"prompt"`
		CronExpr        string                 `json:"cron_expr"`
		IntervalSeconds int                    `json:"interval_seconds"`
		ChannelID       string                 `json:"channel_id"`
		Driver          model.AgentDriverKind  `json:"driver"`
		Model           string                 `json:"model"`
		RuntimeMode     model.AgentRuntimeMode `json:"runtime_mode"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return mcpToolErrorResult("invalid arguments for bettermost_schedule_task")
	}

	ownerUserID := verified.Claims.OwnerUserID
	action := strings.ToLower(strings.TrimSpace(args.Action))

	switch action {
	case "list":
		if !verified.Claims.HasScope(ScopeMCPRead) {
			return mcpToolErrorResult("forbidden: token lacks mcp:read scope")
		}
		schedules, err := backend.ListSchedules(rctx, ownerUserID)
		if err != nil {
			return mapScheduleToolError(err)
		}
		out := make([]MCPScheduleSummary, 0, len(schedules))
		for _, sched := range schedules {
			out = append(out, toMCPScheduleSummary(sched))
		}
		return mcpToolTextResult(map[string]any{
			"schedules": out,
		})

	case "create":
		if !verified.Claims.HasScope(ScopeMCPWrite) {
			return mcpToolErrorResult("forbidden: token lacks mcp:write scope")
		}
		if strings.TrimSpace(args.Prompt) == "" {
			return mcpToolErrorResult("prompt is required to create a schedule")
		}
		ceilingMode, ceilingRank := resolveInitiatingRuntimeModeCeiling(verified)
		requestedMode := model.AgentRuntimeMode(strings.TrimSpace(string(args.RuntimeMode)))
		effectiveRuntimeMode := ceilingMode
		if requestedMode != "" {
			reqRank, ok := runtimeModePrivilegeRank(requestedMode)
			if !ok {
				return mcpToolErrorResult("invalid runtime_mode: expected one of approval-required, auto-accept-edits, auto, full-access")
			}
			if reqRank > ceilingRank {
				return mcpToolErrorResult("forbidden: scheduled task runtime_mode cannot exceed the initiating thread's execution mode")
			}
			effectiveRuntimeMode = requestedMode
		}
		created, err := backend.CreateSchedule(rctx, ownerUserID, CreateScheduleRequest{
			ChannelID:       strings.TrimSpace(args.ChannelID),
			Title:           strings.TrimSpace(args.Title),
			Prompt:          strings.TrimSpace(args.Prompt),
			CronExpr:        strings.TrimSpace(args.CronExpr),
			IntervalSeconds: args.IntervalSeconds,
			Driver:          args.Driver,
			Model:           strings.TrimSpace(args.Model),
			Cwd:             "", // Always use the user's single default workspace folder.
			RuntimeMode:     effectiveRuntimeMode,
		})
		if err != nil {
			return mapScheduleToolError(err)
		}
		return mcpToolTextResult(map[string]any{
			"schedule": toMCPScheduleSummary(created),
		})

	case "pause", "resume":
		if !verified.Claims.HasScope(ScopeMCPWrite) {
			return mcpToolErrorResult("forbidden: token lacks mcp:write scope")
		}
		scheduleID := strings.TrimSpace(args.ScheduleID)
		if scheduleID == "" {
			return mcpToolErrorResult(fmt.Sprintf("schedule_id is required to %s a schedule", action))
		}
		existing, err := backend.GetSchedule(rctx, scheduleID)
		if err != nil {
			return mapScheduleToolError(err)
		}
		if existing == nil || existing.UserId != ownerUserID {
			return mcpToolErrorResult("forbidden: schedule does not belong to current user")
		}
		enabled := action == "resume"
		if enabled {
			_, ceilingRank := resolveInitiatingRuntimeModeCeiling(verified)
			updated, resumeErr := backend.ResumeScheduleWithCeiling(rctx, scheduleID, ownerUserID, ceilingRank)
			if resumeErr != nil {
				if errors.Is(resumeErr, ErrScheduleResumeCeilingExceeded) {
					return mcpToolErrorResult("forbidden: cannot resume a schedule whose runtime_mode exceeds the initiating run's execution mode")
				}
				return mapScheduleToolError(resumeErr)
			}
			return mcpToolTextResult(map[string]any{
				"schedule": toMCPScheduleSummary(updated),
			})
		}
		updated, err := backend.UpdateSchedule(rctx, scheduleID, UpdateScheduleRequest{
			Enabled: &enabled,
		})
		if err != nil {
			return mapScheduleToolError(err)
		}
		return mcpToolTextResult(map[string]any{
			"schedule": toMCPScheduleSummary(updated),
		})

	case "delete":
		if !verified.Claims.HasScope(ScopeMCPWrite) {
			return mcpToolErrorResult("forbidden: token lacks mcp:write scope")
		}
		scheduleID := strings.TrimSpace(args.ScheduleID)
		if scheduleID == "" {
			return mcpToolErrorResult("schedule_id is required to delete a schedule")
		}
		existing, err := backend.GetSchedule(rctx, scheduleID)
		if err != nil {
			return mapScheduleToolError(err)
		}
		if existing == nil || existing.UserId != ownerUserID {
			return mcpToolErrorResult("forbidden: schedule does not belong to current user")
		}
		if err := backend.DeleteSchedule(rctx, scheduleID); err != nil {
			return mapScheduleToolError(err)
		}
		return mcpToolTextResult(map[string]any{
			"deleted":     true,
			"schedule_id": scheduleID,
		})

	default:
		return mcpToolErrorResult("invalid action: expected one of list, create, pause, resume, delete")
	}
}

func mapScheduleToolError(err error) mcpToolCallResult {
	var nf *store.ErrNotFound
	switch {
	case errors.As(err, &nf):
		return mcpToolErrorResult("schedule not found")
	case errors.Is(err, ErrScheduleIntervalTooShort):
		return mcpToolErrorResult("schedule interval must be at least 5 minutes")
	case errors.Is(err, ErrInvalidScheduleExpr):
		return mcpToolErrorResult(fmt.Sprintf("invalid schedule timing: %v", err))
	case errors.Is(err, ErrScheduleLimitReached):
		return mcpToolErrorResult("maximum number of schedules reached")
	case errors.Is(err, ErrScheduleChannelForbidden):
		return mcpToolErrorResult("forbidden: owner user cannot post scheduled runs to this channel")
	case errors.Is(err, ErrScheduleAlreadyRunning):
		return mcpToolErrorResult("schedule already has an active run")
	default:
		return mcpToolErrorResult("schedule operation failed")
	}
}
