// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	// Internal handoff trigger causes. On the wire, ContextHandoff.Reason is normalized to
	// "driver_switch" | "session_lost" for strict compatibility with harness-runner/src/protocol/codec.ts,
	// while the specific trigger cause is preserved in ContextHandoff.Summary.
	HandoffTriggerDriverSwitch     = HandoffReasonDriverSwitch
	HandoffTriggerSessionLost      = HandoffReasonSessionLost
	HandoffTriggerPodRecreated     = "pod_recreated"
	HandoffTriggerEnvironmentReset = "environment_reset"

	// DefaultHandoffMaxRuneBudget approximates ~6,000 tokens (~4 runes/token).
	DefaultHandoffMaxRuneBudget       = 24000
	DefaultHandoffMaxRecentTurns      = 12
	DefaultHandoffMaxTurnContentRunes = 3000

	// Compact fallback defaults used on resumed turns (NativeThreadId != "") so unexpected
	// session_lost misses recover cleanly without bloating normal traffic.
	CompactHandoffMaxRuneBudget       = 12000
	CompactHandoffMaxRecentTurns      = 8
	CompactHandoffMaxTurnContentRunes = 2000

	// Runner prompt formatting overhead (matches harness-runner/src/drivers/codex/codexDriver.ts
	// formatHandoffPromptPrefix: <context_handoff reason="..."> + section headers + </context_handoff>
	// and per-turn "[assistant]: ...\n" framing).
	handoffHeaderOverheadRunes = 110
	handoffTurnOverheadRunes   = 14

	handoffTruncationMarker  = "[...truncated]"
	defaultMinInspectRuns    = 40
	maxToolSummariesPerRun   = 8
	maxToolSummaryItemRunes  = 180
	maxSummaryTopics         = 6
	maxSummaryTopicRunes     = 100
	maxSummaryToolHighlights = 8
	maxFilePathsInSummary    = 4
)

// HandoffPostReader is the minimal post lookup interface needed by BuildContextHandoff.
// AppHost satisfies this interface.
type HandoffPostReader interface {
	GetPost(rctx request.CTX, postID string) (*model.Post, error)
}

// HandoffOptions configures portable context handoff generation and budget packing.
type HandoffOptions struct {
	MaxRuneBudget        int
	MaxRecentTurns       int
	MaxTurnContentRunes  int
	IncludeToolSummaries bool
	ExcludeRunID         string
	// MaxInspectRuns caps the number of most recent terminal runs queried for posts/turn items.
	// Defaults to max(MaxRecentTurns*3, 40) to bound DB work on long threads.
	MaxInspectRuns int
}

// DefaultHandoffOptions returns production defaults for portable context handoff.
func DefaultHandoffOptions() HandoffOptions {
	return HandoffOptions{
		MaxRuneBudget:        DefaultHandoffMaxRuneBudget,
		MaxRecentTurns:       DefaultHandoffMaxRecentTurns,
		MaxTurnContentRunes:  DefaultHandoffMaxTurnContentRunes,
		IncludeToolSummaries: true,
	}
}

// CompactFallbackHandoffOptions returns compact defaults attached as a fallback on resumed turns
// so unexpected resume misses (e.g., pod restart within grace window or cleared disk session)
// recover immediately in the same startTurn call.
func CompactFallbackHandoffOptions() HandoffOptions {
	return HandoffOptions{
		MaxRuneBudget:        CompactHandoffMaxRuneBudget,
		MaxRecentTurns:       CompactHandoffMaxRecentTurns,
		MaxTurnContentRunes:  CompactHandoffMaxTurnContentRunes,
		IncludeToolSummaries: true,
	}
}

func normalizeHandoffOptions(opts HandoffOptions) HandoffOptions {
	if opts.MaxRuneBudget <= 0 {
		opts.MaxRuneBudget = DefaultHandoffMaxRuneBudget
	}
	if opts.MaxRecentTurns <= 0 {
		opts.MaxRecentTurns = DefaultHandoffMaxRecentTurns
	}
	if opts.MaxTurnContentRunes <= 0 {
		opts.MaxTurnContentRunes = DefaultHandoffMaxTurnContentRunes
	}
	if opts.MaxInspectRuns <= 0 {
		opts.MaxInspectRuns = max(opts.MaxRecentTurns*3, defaultMinInspectRuns)
	}
	return opts
}

// normalizeHandoffWireReason maps internal trigger causes to wire-valid ContextHandoff.Reason values.
func normalizeHandoffWireReason(reason string) string {
	switch strings.TrimSpace(reason) {
	case HandoffReasonDriverSwitch:
		return HandoffReasonDriverSwitch
	default:
		return HandoffReasonSessionLost
	}
}

type secretRedactionRule struct {
	pattern     *regexp.Regexp
	replacement string
}

const sensitiveKeyPattern = `(?:\w*_)?(?:openai_api_key|anthropic_api_key|bettermost_runner_token|api_key|access_token|refresh_token|auth_token|client_secret|secret_key|private_key|password|passwd|token|secret|authorization)`

var handoffSecretRules = []secretRedactionRule{
	{
		// Complete OR truncated PEM private key blocks (if closing END marker was cut off).
		pattern:     regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)`),
		replacement: "[REDACTED PRIVATE KEY]",
	},
	{
		pattern:     regexp.MustCompile(`(?i)\b(Bearer\s+)[^\s"',;]+`),
		replacement: "${1}[REDACTED]",
	},
	{
		// Strictly match Authorization: Basic <base64> headers (including JSON/Python dict quoted keys/values)
		// so normal prose ("Basic troubleshooting steps") is untouched.
		pattern:     regexp.MustCompile(`(?i)(["']?authorization["']?\s*[:=]\s*["']?basic\s+)[A-Za-z0-9+/=]{8,}`),
		replacement: "${1}[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`\b(sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{8,})\b`),
		replacement: "[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`\b(ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|ghu_[A-Za-z0-9]{16,}|ghs_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b`),
		replacement: "[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`\b(bmr_[A-Za-z0-9]{16,})\b`),
		replacement: "[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`\b(bmrt_[A-Za-z0-9._-]{16,})\b`),
		replacement: "[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`\b(xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`),
		replacement: "[REDACTED]",
	},
	{
		// Closed double-quoted JSON / shell / YAML / Python dict assignments (including multiline values).
		pattern:     regexp.MustCompile(`(?is)(["']?` + sensitiveKeyPattern + `["']?\s*[=:]\s*)"(?:\\.|[^"\\])*"`),
		replacement: `${1}"[REDACTED]"`,
	},
	{
		// Truncated/unclosed double-quoted assignments (e.g. cut off mid-value at end of line/title).
		pattern:     regexp.MustCompile(`(?im)(["']?` + sensitiveKeyPattern + `["']?\s*[=:]\s*)"(?:\\.|[^"\\\r\n])*$`),
		replacement: `${1}"[REDACTED]"`,
	},
	{
		// Closed single-quoted shell / YAML / Python dict assignments (including multiline values).
		pattern:     regexp.MustCompile(`(?is)(["']?` + sensitiveKeyPattern + `["']?\s*[=:]\s*)'(?:\\.|[^'\\])*'`),
		replacement: `${1}'[REDACTED]'`,
	},
	{
		// Truncated/unclosed single-quoted assignments.
		pattern:     regexp.MustCompile(`(?im)(["']?` + sensitiveKeyPattern + `["']?\s*[=:]\s*)'(?:\\.|[^'\\\r\n])*$`),
		replacement: `${1}'[REDACTED]'`,
	},
	{
		// Unquoted shell / YAML / env assignments: OPENAI_API_KEY=secret123, api_key: abc
		pattern:     regexp.MustCompile(`(?i)\b(` + sensitiveKeyPattern + `\s*[=:]\s*)[^\s"',;{}\[\]]+`),
		replacement: "${1}[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`(https?://[^:\s/@]+:)[^@\s/]+(@)`),
		replacement: "${1}[REDACTED]${2}",
	},
}

// RedactSecrets masks common API keys, bearer/basic tokens, runner tokens, PEM keys (complete
// or truncated), URL credentials, and quoted/unquoted key-value secrets without mangling prose.
func RedactSecrets(text string) string {
	if text == "" {
		return ""
	}
	out := text
	for _, rule := range handoffSecretRules {
		out = rule.pattern.ReplaceAllString(out, rule.replacement)
	}
	return out
}

// truncateHandoffRunes truncates s cleanly on UTF-8 rune boundaries so the result has at most
// maxRunes runes, appending "[...truncated]" when space permits.
func truncateHandoffRunes(s string, maxRunes int) (string, bool) {
	if maxRunes <= 0 {
		return "", s != ""
	}
	if utf8.RuneCountInString(s) <= maxRunes {
		return s, false
	}
	runes := []rune(s)
	markerRunes := utf8.RuneCountInString(handoffTruncationMarker)
	if maxRunes <= markerRunes {
		return string(runes[:maxRunes]), true
	}
	keep := maxRunes - markerRunes
	prefix := strings.TrimRight(string(runes[:keep]), " \t\r\n")
	if prefix == "" {
		prefix = string(runes[:keep])
	}
	return prefix + handoffTruncationMarker, true
}

func isStoreNotFound(err error) bool {
	if err == nil {
		return false
	}
	var nf *store.ErrNotFound
	return errors.As(err, &nf)
}

type extractedHandoffTurn struct {
	turn          HandoffTurn
	topicExcerpt  string
	toolSummaries []string
}

// BuildContextHandoff reconstructs portable conversation context from PostgreSQL (runs, posts,
// and structured turn items) when switching harness drivers, recovering a lost native session,
// or handling pod recreation / environment resets.
//
// Returns (nil, nil) if the thread has no completed/terminal turns with recoverable content
// or if MaxRuneBudget cannot even accommodate the runner framing overhead.
// Propagates operational database/post-store errors (ignoring store.ErrNotFound for deleted posts).
func BuildContextHandoff(
	rctx request.CTX,
	st store.AgentHarnessStore,
	host HandoffPostReader,
	thread *model.AgentThread,
	reason string,
	opts HandoffOptions,
) (*ContextHandoff, error) {
	if thread == nil || st == nil {
		return nil, nil
	}
	masterCtx := store.RequestContextWithMaster(rctx)
	runs, err := st.ListRunsByThread(masterCtx, thread.Id, 0)
	if err != nil {
		return nil, err
	}
	return BuildContextHandoffWithRuns(masterCtx, st, host, thread, runs, reason, opts)
}

// BuildContextHandoffWithRuns builds portable context handoff using an already-fetched slice of
// thread runs, avoiding duplicate ListRunsByThread queries under lockThread.
func BuildContextHandoffWithRuns(
	rctx request.CTX,
	st store.AgentHarnessStore,
	host HandoffPostReader,
	thread *model.AgentThread,
	runs []*model.AgentRun,
	reason string,
	opts HandoffOptions,
) (*ContextHandoff, error) {
	if thread == nil || st == nil || len(runs) == 0 {
		return nil, nil
	}
	opts = normalizeHandoffOptions(opts)

	// If MaxRuneBudget cannot even fit the runner prompt framing overhead, return (nil, nil)
	// so the rendered prompt invariant `renderedRuneCount(handoff) <= MaxRuneBudget` holds strictly.
	contentBudget := opts.MaxRuneBudget - handoffHeaderOverheadRunes
	if contentBudget <= 0 {
		return nil, nil
	}

	masterCtx := store.RequestContextWithMaster(rctx)

	// Copy and sort deterministically in chronological order (CreateAt ASC, Id ASC).
	orderedRuns := make([]*model.AgentRun, 0, len(runs))
	for _, r := range runs {
		if r == nil || !r.Status.IsTerminal() {
			continue
		}
		if opts.ExcludeRunID != "" && r.Id == opts.ExcludeRunID {
			continue
		}
		orderedRuns = append(orderedRuns, r)
	}
	if len(orderedRuns) == 0 {
		return nil, nil
	}
	sort.Slice(orderedRuns, func(i, j int) bool {
		if orderedRuns[i].CreateAt != orderedRuns[j].CreateAt {
			return orderedRuns[i].CreateAt < orderedRuns[j].CreateAt
		}
		return orderedRuns[i].Id < orderedRuns[j].Id
	})

	// Bound DB reads on very long threads to the most recent MaxInspectRuns terminal runs.
	skippedOldRuns := 0
	if len(orderedRuns) > opts.MaxInspectRuns {
		skippedOldRuns = len(orderedRuns) - opts.MaxInspectRuns
		orderedRuns = orderedRuns[skippedOldRuns:]
	}

	extracted := make([]extractedHandoffTurn, 0, len(orderedRuns)*2)
	for _, r := range orderedRuns {
		var userMsg string
		if r.TriggerPostId != "" && host != nil {
			p, pErr := host.GetPost(masterCtx, r.TriggerPostId)
			if pErr != nil {
				if !isStoreNotFound(pErr) {
					return nil, fmt.Errorf("handoff get trigger post %s: %w", r.TriggerPostId, pErr)
				}
			} else if p != nil {
				userMsg = strings.TrimSpace(p.Message)
			}
		}

		var assistantMsg string
		responsePostDeleted := false
		if r.ResponsePostId != "" && host != nil {
			p, pErr := host.GetPost(masterCtx, r.ResponsePostId)
			if pErr != nil {
				if !isStoreNotFound(pErr) {
					return nil, fmt.Errorf("handoff get response post %s: %w", r.ResponsePostId, pErr)
				}
				responsePostDeleted = true
			} else if p != nil {
				if p.DeleteAt != 0 {
					responsePostDeleted = true
				} else {
					assistantMsg = strings.TrimSpace(p.Message)
				}
			}
		}

		items, iErr := st.ListTurnItemsByRun(masterCtx, r.Id)
		if iErr != nil && !isStoreNotFound(iErr) {
			return nil, fmt.Errorf("handoff list turn items for run %s: %w", r.Id, iErr)
		}

		// Fall back to persisted AgentTurnItem text ONLY when the response post was never created
		// or still exists with empty Message — NEVER resurrect a response post deleted by the user!
		if assistantMsg == "" && !responsePostDeleted && len(items) > 0 {
			assistantMsg = extractFallbackAssistantText(items)
		}

		var toolSummaries []string
		if opts.IncludeToolSummaries && len(items) > 0 {
			toolSummaries = extractCompactToolSummaries(items)
		}

		if userMsg != "" {
			// Always redact BEFORE collapsing/truncating.
			sanitizedUser := RedactSecrets(userMsg)
			topic, _ := truncateHandoffRunes(collapseWhitespace(sanitizedUser), maxSummaryTopicRunes)
			extracted = append(extracted, extractedHandoffTurn{
				turn: HandoffTurn{
					Role:    "user",
					Content: sanitizedUser,
					RunID:   r.Id,
					Status:  string(r.Status),
				},
				topicExcerpt: topic,
			})
		}

		if assistantMsg != "" || len(toolSummaries) > 0 {
			// Always redact BEFORE combining/truncating.
			sanitizedAssistant := RedactSecrets(assistantMsg)
			combined := formatAssistantHandoffContent(sanitizedAssistant, toolSummaries)
			extracted = append(extracted, extractedHandoffTurn{
				turn: HandoffTurn{
					Role:    "assistant",
					Content: combined,
					RunID:   r.Id,
					Status:  string(r.Status),
				},
				toolSummaries: toolSummaries,
			})
		}
	}

	if len(extracted) == 0 {
		return nil, nil
	}

	// Clamp each individual turn content to MaxTurnContentRunes (after redaction).
	anyTruncated := skippedOldRuns > 0
	for i := range extracted {
		clamped, wasTruncated := truncateHandoffRunes(extracted[i].turn.Content, opts.MaxTurnContentRunes)
		extracted[i].turn.Content = clamped
		if wasTruncated {
			anyTruncated = true
		}
	}

	wireReason := normalizeHandoffWireReason(reason)
	triggerLabel := strings.TrimSpace(reason)
	if triggerLabel == "" {
		triggerLabel = wireReason
	}
	safeTitle := RedactSecrets(strings.TrimSpace(thread.Title))
	skippedOldMessages := skippedOldRuns * 2
	totalMessages := len(extracted) + skippedOldMessages

	// Pass 1: Candidate window of up to MaxRecentTurns newest entries.
	startIdx := 0
	if len(extracted) > opts.MaxRecentTurns {
		startIdx = len(extracted) - opts.MaxRecentTurns
	}
	omitted := extracted[:startIdx]
	kept := extracted[startIdx:]

	summary := buildHandoffSummary(safeTitle, wireReason, triggerLabel, totalMessages, omitted, skippedOldRuns)
	keptRunesWithOverhead := sumExtractedTurnRunesWithOverhead(kept)

	if utf8.RuneCountInString(summary)+keptRunesWithOverhead <= contentBudget {
		recent := make([]HandoffTurn, 0, len(kept))
		for _, item := range kept {
			recent = append(recent, item.turn)
		}
		totalOmitted := len(omitted) + skippedOldMessages
		if totalOmitted > 0 {
			anyTruncated = true
		}
		return &ContextHandoff{
			Reason:       wireReason,
			Summary:      summary,
			RecentTurns:  recent,
			OmittedTurns: totalOmitted,
			Truncated:    anyTruncated,
		}, nil
	}

	// Pass 2: Over contentBudget — reserve space for structured Summary and pack newest turns first.
	anyTruncated = true
	summaryReserve := min(contentBudget/3, 4000)
	if contentBudget >= 600 && summaryReserve < 200 {
		summaryReserve = 200
	}
	if summaryReserve > contentBudget {
		summaryReserve = contentBudget
	}
	turnsBudget := contentBudget - summaryReserve

	packedRev := make([]HandoffTurn, 0, len(kept))
	usedTurnBudget := 0
	packedCount := 0

	for i := len(kept) - 1; i >= 0; i-- {
		t := kept[i].turn
		cost := utf8.RuneCountInString(t.Content) + handoffTurnOverheadRunes
		if usedTurnBudget+cost <= turnsBudget {
			packedRev = append(packedRev, t)
			usedTurnBudget += cost
			packedCount++
			continue
		}
		if packedCount == 0 && turnsBudget > handoffTurnOverheadRunes {
			trimmed, _ := truncateHandoffRunes(t.Content, turnsBudget-handoffTurnOverheadRunes)
			t.Content = trimmed
			packedRev = append(packedRev, t)
			usedTurnBudget += utf8.RuneCountInString(t.Content) + handoffTurnOverheadRunes
			packedCount++
		}
		break
	}

	// Reverse packedRev back into chronological order.
	recent := make([]HandoffTurn, len(packedRev))
	for i := range packedRev {
		recent[len(packedRev)-1-i] = packedRev[i]
	}

	omittedInWindowCount := len(extracted) - len(recent)
	omittedInWindow := extracted[:omittedInWindowCount]
	totalOmitted := omittedInWindowCount + skippedOldMessages
	summary = buildHandoffSummary(safeTitle, wireReason, triggerLabel, totalMessages, omittedInWindow, skippedOldRuns)

	remainingSummaryBudget := contentBudget - usedTurnBudget
	if remainingSummaryBudget < 0 {
		remainingSummaryBudget = 0
	}
	if utf8.RuneCountInString(summary) > remainingSummaryBudget {
		summary, _ = truncateHandoffRunes(summary, remainingSummaryBudget)
	}

	return &ContextHandoff{
		Reason:       wireReason,
		Summary:      summary,
		RecentTurns:  recent,
		OmittedTurns: totalOmitted,
		Truncated:    anyTruncated,
	}, nil
}

func sumExtractedTurnRunesWithOverhead(items []extractedHandoffTurn) int {
	total := 0
	for _, it := range items {
		total += utf8.RuneCountInString(it.turn.Content) + handoffTurnOverheadRunes
	}
	return total
}

func buildHandoffSummary(
	safeTitle string,
	wireReason string,
	triggerLabel string,
	totalTurns int,
	omitted []extractedHandoffTurn,
	skippedOldRuns int,
) string {
	var b strings.Builder
	reasonDesc := wireReason
	if triggerLabel != "" && triggerLabel != wireReason {
		reasonDesc = fmt.Sprintf("%s (%s)", triggerLabel, wireReason)
	}

	if safeTitle != "" {
		fmt.Fprintf(&b, "Continuing thread %q (%d prior message(s)) after %s.", safeTitle, totalTurns, reasonDesc)
	} else {
		fmt.Fprintf(&b, "Continuing thread (%d prior message(s)) after %s.", totalTurns, reasonDesc)
	}

	totalOmitted := len(omitted) + skippedOldRuns*2
	if totalOmitted == 0 {
		return b.String()
	}

	if skippedOldRuns > 0 {
		fmt.Fprintf(&b, " %d earlier message(s) omitted (including %d older run(s) beyond window) and summarized below.", totalOmitted, skippedOldRuns)
	} else {
		fmt.Fprintf(&b, " %d earlier message(s) omitted and summarized below.", totalOmitted)
	}

	topics := make([]string, 0, maxSummaryTopics)
	tools := make([]string, 0, maxSummaryToolHighlights)
	seenTools := make(map[string]struct{})

	for _, item := range omitted {
		if item.topicExcerpt != "" && len(topics) < maxSummaryTopics {
			topics = append(topics, item.topicExcerpt)
		}
		for _, ts := range item.toolSummaries {
			if len(tools) >= maxSummaryToolHighlights {
				break
			}
			if _, exists := seenTools[ts]; !exists {
				seenTools[ts] = struct{}{}
				tools = append(tools, ts)
			}
		}
	}

	if len(topics) > 0 {
		b.WriteString("\nEarlier topics: ")
		b.WriteString(strings.Join(topics, "; "))
		b.WriteString(".")
	}
	if len(tools) > 0 {
		b.WriteString("\nEarlier tools/actions: ")
		b.WriteString(strings.Join(tools, "; "))
		b.WriteString(".")
	}

	return b.String()
}

func extractFallbackAssistantText(items []*model.AgentTurnItem) string {
	var completedParts []string
	var fallbackParts []string
	seenCompleted := make(map[string]struct{})

	for _, item := range items {
		if item == nil {
			continue
		}
		isTextKind := item.Kind == model.AgentTurnItemKindText || string(item.Kind) == "final_text"
		if !isTextKind {
			continue
		}
		txt := extractTextPayload(item.Payload)
		if txt == "" {
			continue
		}
		if item.Status == model.AgentTurnItemStatusCompleted || item.Status == "" {
			if _, dup := seenCompleted[txt]; !dup {
				seenCompleted[txt] = struct{}{}
				completedParts = append(completedParts, txt)
			}
		} else {
			fallbackParts = append(fallbackParts, txt)
		}
	}

	if len(completedParts) > 0 {
		return strings.Join(completedParts, "\n\n")
	}
	if len(fallbackParts) > 0 {
		return strings.Join(fallbackParts, "\n\n")
	}
	return ""
}

func extractTextPayload(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var payload struct {
		Text    string `json:"text"`
		Content string `json:"content"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return ""
	}
	if s := strings.TrimSpace(payload.Text); s != "" {
		return s
	}
	if s := strings.TrimSpace(payload.Content); s != "" {
		return s
	}
	return strings.TrimSpace(payload.Message)
}

func extractCompactToolSummaries(items []*model.AgentTurnItem) []string {
	summaries := make([]string, 0)
	omittedItems := 0

	for _, item := range items {
		if item == nil {
			continue
		}
		// Summarize only completed/terminal items (skip transient pending/running items).
		if item.Status == model.AgentTurnItemStatusPending || item.Status == model.AgentTurnItemStatusRunning {
			continue
		}

		line := summarizeTurnItem(item)
		if line == "" {
			continue
		}
		// Final redaction pass before rune clamping.
		line = RedactSecrets(line)
		line, _ = truncateHandoffRunes(line, maxToolSummaryItemRunes)

		if len(summaries) < maxToolSummariesPerRun {
			summaries = append(summaries, line)
		} else {
			omittedItems++
		}
	}

	if omittedItems > 0 {
		summaries = append(summaries, fmt.Sprintf("(+%d more tool/action items)", omittedItems))
	}
	return summaries
}

func summarizeTurnItem(item *model.AgentTurnItem) string {
	status := string(item.Status)
	if status == "" {
		status = "completed"
	}

	switch {
	case item.Kind == model.AgentTurnItemKindCommand:
		var p struct {
			Command  string `json:"command"`
			ExitCode *int   `json:"exit_code"`
		}
		_ = json.Unmarshal(item.Payload, &p)
		label := strings.TrimSpace(RedactSecrets(p.Command))
		if label == "" {
			label = strings.TrimSpace(RedactSecrets(item.Title))
		}
		if label == "" {
			label = "command"
		}
		label = collapseWhitespace(label)
		if p.ExitCode != nil {
			return fmt.Sprintf("[command] %s (%s, exit=%d)", label, status, *p.ExitCode)
		}
		return fmt.Sprintf("[command] %s (%s)", label, status)

	case item.Kind == model.AgentTurnItemKindFileChange || string(item.Kind) == "diff":
		var p struct {
			Path    string   `json:"path"`
			Files   []string `json:"files"`
			Changes []struct {
				Path string `json:"path"`
				Kind string `json:"kind"`
			} `json:"changes"`
		}
		_ = json.Unmarshal(item.Payload, &p)
		paths := make([]string, 0, len(p.Changes)+len(p.Files)+1)
		seen := make(map[string]struct{})
		addPath := func(s string) {
			s = strings.TrimSpace(RedactSecrets(s))
			if s == "" {
				return
			}
			if _, ok := seen[s]; !ok {
				seen[s] = struct{}{}
				paths = append(paths, s)
			}
		}
		for _, ch := range p.Changes {
			addPath(ch.Path)
		}
		for _, f := range p.Files {
			addPath(f)
		}
		addPath(p.Path)

		title := collapseWhitespace(strings.TrimSpace(RedactSecrets(item.Title)))
		if len(paths) > 0 {
			shown := paths
			extra := ""
			if len(paths) > maxFilePathsInSummary {
				shown = paths[:maxFilePathsInSummary]
				extra = fmt.Sprintf(" (+%d more)", len(paths)-maxFilePathsInSummary)
			}
			if title != "" {
				return fmt.Sprintf("[file_change] %s: %s%s (%s)", title, strings.Join(shown, ", "), extra, status)
			}
			return fmt.Sprintf("[file_change] %s%s (%s)", strings.Join(shown, ", "), extra, status)
		}
		if title == "" {
			title = "file_change"
		}
		return fmt.Sprintf("[file_change] %s (%s)", title, status)

	case item.Kind == model.AgentTurnItemKindToolCall:
		var p struct {
			ToolName string `json:"tool_name"`
			Name     string `json:"name"`
			Query    string `json:"query"`
			Error    string `json:"error"`
		}
		_ = json.Unmarshal(item.Payload, &p)
		name := strings.TrimSpace(RedactSecrets(p.ToolName))
		if name == "" {
			name = strings.TrimSpace(RedactSecrets(p.Name))
		}
		if name == "" {
			name = strings.TrimSpace(RedactSecrets(item.Title))
		}
		if name == "" {
			name = "tool"
		}
		name = collapseWhitespace(name)
		detail := ""
		if q := collapseWhitespace(strings.TrimSpace(RedactSecrets(p.Query))); q != "" {
			detail = ": " + q
		} else if e := collapseWhitespace(strings.TrimSpace(RedactSecrets(p.Error))); e != "" {
			detail = ": error=" + e
		}
		return fmt.Sprintf("[tool_call] %s%s (%s)", name, detail, status)

	case item.Kind == model.AgentTurnItemKindPlan:
		var p struct {
			Explanation string `json:"explanation"`
			Markdown    string `json:"markdown"`
			Steps       []struct {
				Text   string `json:"text"`
				Status string `json:"status"`
			} `json:"steps"`
		}
		_ = json.Unmarshal(item.Payload, &p)
		title := collapseWhitespace(strings.TrimSpace(RedactSecrets(item.Title)))
		if title == "" {
			title = collapseWhitespace(strings.TrimSpace(RedactSecrets(p.Explanation)))
		}
		if title == "" {
			title = "Plan"
		}
		if len(p.Steps) > 0 {
			done := 0
			for _, st := range p.Steps {
				if st.Status == string(model.AgentTurnItemStatusCompleted) {
					done++
				}
			}
			return fmt.Sprintf("[plan] %s (%d/%d steps completed)", title, done, len(p.Steps))
		}
		// Redact raw markdown BEFORE collapsing whitespace and truncating so truncated PEMs
		// or multiline secrets can never leak across a truncation boundary.
		if md := collapseWhitespace(strings.TrimSpace(RedactSecrets(p.Markdown))); md != "" {
			excerpt, _ := truncateHandoffRunes(md, 90)
			return fmt.Sprintf("[plan] %s: %s (%s)", title, excerpt, status)
		}
		return fmt.Sprintf("[plan] %s (%s)", title, status)

	case item.Kind == model.AgentTurnItemKindError:
		var p struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(item.Payload, &p)
		msg := collapseWhitespace(strings.TrimSpace(RedactSecrets(p.Message)))
		if msg == "" {
			msg = collapseWhitespace(strings.TrimSpace(RedactSecrets(item.Title)))
		}
		if msg == "" {
			msg = strings.TrimSpace(p.Code)
		}
		if msg == "" {
			return ""
		}
		return fmt.Sprintf("[error] %s", msg)

	default:
		return ""
	}
}

func formatAssistantHandoffContent(assistantMsg string, toolSummaries []string) string {
	if len(toolSummaries) == 0 {
		return assistantMsg
	}
	var b strings.Builder
	if assistantMsg != "" {
		b.WriteString(assistantMsg)
		b.WriteString("\n\n")
	}
	b.WriteString("Tools & actions:\n")
	for i, s := range toolSummaries {
		if i > 0 {
			b.WriteByte('\n')
		}
		b.WriteString("- ")
		b.WriteString(s)
	}
	return b.String()
}

func collapseWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}
