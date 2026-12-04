// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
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

	handoffTruncationMarker  = "[...truncated]"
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

var handoffSecretRules = []secretRedactionRule{
	{
		pattern:     regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`),
		replacement: "[REDACTED PRIVATE KEY]",
	},
	{
		pattern:     regexp.MustCompile(`(?i)\b(Bearer\s+)[^\s"',;]+`),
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
		pattern:     regexp.MustCompile(`\b(xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`),
		replacement: "[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`(?i)\b((?:OPENAI_API_KEY|ANTHROPIC_API_KEY|BETTERMOST_RUNNER_TOKEN|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|PRIVATE_KEY|PASSWORD|PASSWD)\s*[=:]\s*)[^\s"',;]+`),
		replacement: "${1}[REDACTED]",
	},
	{
		pattern:     regexp.MustCompile(`(https?://[^:\s/@]+:)[^@\s/]+(@)`),
		replacement: "${1}[REDACTED]${2}",
	},
}

// RedactSecrets masks common API keys, bearer tokens, runner tokens, and credentials in text.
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

type extractedHandoffTurn struct {
	turn          HandoffTurn
	topicExcerpt  string
	toolSummaries []string
}

// BuildContextHandoff reconstructs portable conversation context from PostgreSQL (runs, posts,
// and structured turn items) when switching harness drivers, recovering a lost native session,
// or handling pod recreation / environment resets.
//
// Returns (nil, nil) if the thread has no completed/terminal turns with recoverable content.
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
	opts = normalizeHandoffOptions(opts)

	masterCtx := store.RequestContextWithMaster(rctx)
	runs, err := st.ListRunsByThread(masterCtx, thread.Id, 0)
	if err != nil {
		return nil, err
	}
	if len(runs) == 0 {
		return nil, nil
	}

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

	extracted := make([]extractedHandoffTurn, 0, len(orderedRuns)*2)
	for _, r := range orderedRuns {
		var userMsg string
		if r.TriggerPostId != "" && host != nil {
			if p, pErr := host.GetPost(masterCtx, r.TriggerPostId); pErr == nil && p != nil {
				userMsg = strings.TrimSpace(p.Message)
			}
		}

		var assistantMsg string
		if r.ResponsePostId != "" && host != nil {
			if p, pErr := host.GetPost(masterCtx, r.ResponsePostId); pErr == nil && p != nil {
				assistantMsg = strings.TrimSpace(p.Message)
			}
		}

		var items []*model.AgentTurnItem
		if list, iErr := st.ListTurnItemsByRun(masterCtx, r.Id); iErr == nil {
			items = list
		}

		if assistantMsg == "" && len(items) > 0 {
			assistantMsg = extractFallbackAssistantText(items)
		}

		var toolSummaries []string
		if opts.IncludeToolSummaries && len(items) > 0 {
			toolSummaries = extractCompactToolSummaries(items)
		}

		if userMsg != "" {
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

	// Clamp each individual turn content to MaxTurnContentRunes.
	anyTruncated := false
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

	// Pass 1: Candidate window of up to MaxRecentTurns newest entries.
	startIdx := 0
	if len(extracted) > opts.MaxRecentTurns {
		startIdx = len(extracted) - opts.MaxRecentTurns
	}
	omitted := extracted[:startIdx]
	kept := extracted[startIdx:]

	summary := buildHandoffSummary(safeTitle, wireReason, triggerLabel, len(extracted), omitted)
	keptRunes := sumExtractedTurnRunes(kept)

	if utf8.RuneCountInString(summary)+keptRunes <= opts.MaxRuneBudget {
		recent := make([]HandoffTurn, 0, len(kept))
		for _, item := range kept {
			recent = append(recent, item.turn)
		}
		if len(omitted) > 0 {
			anyTruncated = true
		}
		return &ContextHandoff{
			Reason:       wireReason,
			Summary:      summary,
			RecentTurns:  recent,
			OmittedTurns: len(omitted),
			Truncated:    anyTruncated,
		}, nil
	}

	// Pass 2: Over total MaxRuneBudget — reserve space for structured Summary and pack newest turns first.
	anyTruncated = true
	summaryReserve := min(opts.MaxRuneBudget/3, 4000)
	if opts.MaxRuneBudget >= 600 && summaryReserve < 200 {
		summaryReserve = 200
	}
	if summaryReserve > opts.MaxRuneBudget {
		summaryReserve = opts.MaxRuneBudget
	}
	turnsBudget := opts.MaxRuneBudget - summaryReserve

	packedRev := make([]HandoffTurn, 0, len(kept))
	usedTurnRunes := 0
	packedCount := 0

	for i := len(kept) - 1; i >= 0; i-- {
		t := kept[i].turn
		rCount := utf8.RuneCountInString(t.Content)
		if usedTurnRunes+rCount <= turnsBudget {
			packedRev = append(packedRev, t)
			usedTurnRunes += rCount
			packedCount++
			continue
		}
		if packedCount == 0 && turnsBudget > 0 {
			trimmed, _ := truncateHandoffRunes(t.Content, turnsBudget)
			t.Content = trimmed
			packedRev = append(packedRev, t)
			usedTurnRunes += utf8.RuneCountInString(t.Content)
			packedCount++
		}
		break
	}

	// Reverse packedRev back into chronological order.
	recent := make([]HandoffTurn, len(packedRev))
	for i := range packedRev {
		recent[len(packedRev)-1-i] = packedRev[i]
	}

	omittedCount := len(extracted) - len(recent)
	omittedAll := extracted[:omittedCount]
	summary = buildHandoffSummary(safeTitle, wireReason, triggerLabel, len(extracted), omittedAll)

	remainingSummaryBudget := opts.MaxRuneBudget - usedTurnRunes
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
		OmittedTurns: omittedCount,
		Truncated:    anyTruncated,
	}, nil
}

func sumExtractedTurnRunes(items []extractedHandoffTurn) int {
	total := 0
	for _, it := range items {
		total += utf8.RuneCountInString(it.turn.Content)
	}
	return total
}

func buildHandoffSummary(
	safeTitle string,
	wireReason string,
	triggerLabel string,
	totalTurns int,
	omitted []extractedHandoffTurn,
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

	if len(omitted) == 0 {
		return b.String()
	}

	fmt.Fprintf(&b, " %d earlier message(s) omitted and summarized below.", len(omitted))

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
		label := strings.TrimSpace(p.Command)
		if label == "" {
			label = strings.TrimSpace(item.Title)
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
			s = strings.TrimSpace(s)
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

		title := collapseWhitespace(strings.TrimSpace(item.Title))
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
		name := strings.TrimSpace(p.ToolName)
		if name == "" {
			name = strings.TrimSpace(p.Name)
		}
		if name == "" {
			name = strings.TrimSpace(item.Title)
		}
		if name == "" {
			name = "tool"
		}
		name = collapseWhitespace(name)
		detail := ""
		if q := collapseWhitespace(strings.TrimSpace(p.Query)); q != "" {
			detail = ": " + q
		} else if e := collapseWhitespace(strings.TrimSpace(p.Error)); e != "" {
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
		title := collapseWhitespace(strings.TrimSpace(item.Title))
		if title == "" {
			title = collapseWhitespace(strings.TrimSpace(p.Explanation))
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
		if md := collapseWhitespace(strings.TrimSpace(p.Markdown)); md != "" {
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
		msg := collapseWhitespace(strings.TrimSpace(p.Message))
		if msg == "" {
			msg = collapseWhitespace(strings.TrimSpace(item.Title))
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
