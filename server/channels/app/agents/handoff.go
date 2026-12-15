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

	// Model-window-aware budget defaults (aligned with pingdotgg/t3code handoffBudget.ts).
	DefaultHandoffTokenCap           = 16000
	MaxHandoffByteCap                = 64000
	DefaultHandoffWindowTokens       = 128000
	HandoffImageAttachmentTokens     = 8192
	HandoffFileAttachmentTokens      = 4096
	HandoffMinWorkReserveTokens      = 16000
	DefaultHandoffCommandOutputRunes = 2000

	// DefaultHandoffMaxRuneBudget approximates ~6,000 tokens (~4 runes/token).
	// DefaultHandoffOptions now computes a window-aware budget up to MaxHandoffByteCap (64,000),
	// while preserving this constant for callers that configure an explicit rune cap.
	DefaultHandoffMaxRuneBudget       = 24000
	DefaultHandoffMaxRecentTurns      = 12
	DefaultHandoffMaxTurnContentRunes = 3000

	// Compact fallback defaults used on resumed turns (NativeThreadId != "") so unexpected
	// session_lost misses recover cleanly without bloating normal traffic.
	CompactHandoffMaxRuneBudget       = 12000
	CompactHandoffTokenCap            = CompactHandoffMaxRuneBudget / 4
	CompactHandoffMaxRecentTurns      = 8
	CompactHandoffMaxTurnContentRunes = 2000

	// Runner prompt formatting overhead (matches harness-runner/src/drivers/codex/codexDriver.ts
	// formatHandoffPromptPrefix: <context_handoff reason="..."> + section headers + </context_handoff>
	// and per-turn "[assistant]: ...\n" framing).
	handoffHeaderOverheadRunes = 110
	handoffTurnOverheadRunes   = 14

	handoffTruncationMarker        = "[...truncated]"
	handoffCommandTruncationPrefix = "[truncated]\n"
	minCommandOutputTailRunes      = 64
	commandRedactLookbehindRunes   = 4096
	defaultMinInspectRuns          = 40
	maxToolSummariesPerRun         = 8
	maxToolSummaryItemRunes        = 180
	maxSummaryTopics               = 6
	maxSummaryTopicRunes           = 100
	maxSummaryToolHighlights       = 8
	maxFilePathsInSummary          = 4
)

// HandoffPostReader is the minimal post lookup interface needed by BuildContextHandoff.
// AppHost satisfies this interface.
type HandoffPostReader interface {
	GetPost(rctx request.CTX, postID string) (*model.Post, error)
}

// HandoffBudgetInput specifies the inputs for model-window-aware handoff budget calculation.
type HandoffBudgetInput struct {
	// TokenCap is the maximum handoff token cap (4 bytes/token, clamped to MaxHandoffByteCap).
	// Defaults to DefaultHandoffTokenCap (16,000 -> 64,000) when <= 0 and ByteCap <= 0.
	TokenCap int
	// ByteCap optionally caps the handoff budget directly. When both ByteCap and TokenCap are > 0,
	// the smaller of ByteCap and HandoffByteCap(TokenCap) applies.
	ByteCap int
	// ModelContextWindow is the target model's context window in tokens (from AgentProviderInstance.Models).
	// Defaults to DefaultHandoffWindowTokens (128,000) when <= 0.
	ModelContextWindow int
	// AutoCompactThreshold optionally caps the effective context window when > 0.
	AutoCompactThreshold int
	// NativeContextTokens is already-occupied tokens in the target native session (0 for fresh sessions).
	NativeContextTokens int
	// HasMeasuredNativeUsage indicates NativeContextTokens came from measured provider telemetry;
	// a measured session reserves room for one turn (16k) rather than a quarter of its window.
	HasMeasuredNativeUsage bool
	// CurrentPrompt is the current user prompt dispatched alongside the handoff.
	CurrentPrompt string
	// Attachments are the image/file attachments sent on the current turn.
	Attachments []TurnAttachment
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

	// Window-aware budget inputs (all optional; zero values fall back to safe defaults).
	TokenCap               int
	ModelContextWindow     int
	AutoCompactThreshold   int
	NativeContextTokens    int
	HasMeasuredNativeUsage bool
	CurrentPrompt          string
	Attachments            []TurnAttachment

	// MaxCommandOutputRunes caps handed-off command item output (tail-preserved, prefixed with "[truncated]\n").
	// Defaults to DefaultHandoffCommandOutputRunes (2,000).
	MaxCommandOutputRunes int
}

// DefaultHandoffOptions returns production defaults for portable context handoff.
func DefaultHandoffOptions() HandoffOptions {
	return HandoffOptions{
		MaxRuneBudget:         MaxHandoffByteCap,
		TokenCap:              DefaultHandoffTokenCap,
		MaxRecentTurns:        DefaultHandoffMaxRecentTurns,
		MaxTurnContentRunes:   DefaultHandoffMaxTurnContentRunes,
		MaxCommandOutputRunes: DefaultHandoffCommandOutputRunes,
		IncludeToolSummaries:  true,
	}
}

// CompactFallbackHandoffOptions returns compact defaults attached as a fallback on resumed turns
// so unexpected resume misses (e.g., pod restart within grace window or cleared disk session)
// recover immediately in the same startTurn call.
func CompactFallbackHandoffOptions() HandoffOptions {
	return HandoffOptions{
		MaxRuneBudget:         CompactHandoffMaxRuneBudget,
		TokenCap:              CompactHandoffTokenCap,
		MaxRecentTurns:        CompactHandoffMaxRecentTurns,
		MaxTurnContentRunes:   CompactHandoffMaxTurnContentRunes,
		MaxCommandOutputRunes: DefaultHandoffCommandOutputRunes,
		IncludeToolSummaries:  true,
	}
}

func normalizeHandoffOptions(opts HandoffOptions) HandoffOptions {
	if opts.MaxRuneBudget < 0 {
		opts.MaxRuneBudget = 0
	}
	if opts.TokenCap < 0 {
		opts.TokenCap = 0
	}
	if opts.MaxRecentTurns <= 0 {
		opts.MaxRecentTurns = DefaultHandoffMaxRecentTurns
	}
	if opts.MaxTurnContentRunes <= 0 {
		opts.MaxTurnContentRunes = DefaultHandoffMaxTurnContentRunes
	}
	if opts.MaxCommandOutputRunes <= 0 {
		opts.MaxCommandOutputRunes = DefaultHandoffCommandOutputRunes
	}
	if opts.MaxInspectRuns <= 0 {
		opts.MaxInspectRuns = max(opts.MaxRecentTurns*3, defaultMinInspectRuns)
	}
	return opts
}

// HandoffByteCap converts a token cap to a byte/rune cap at ~4 bytes/token, clamped to MaxHandoffByteCap.
func HandoffByteCap(tokenCap int) int {
	if tokenCap <= 0 {
		tokenCap = DefaultHandoffTokenCap
	}
	return min(MaxHandoffByteCap, tokenCap*4)
}

func isImageAttachment(att TurnAttachment) bool {
	mime := strings.ToLower(strings.TrimSpace(att.MimeType))
	if strings.HasPrefix(mime, "image/") {
		return true
	}
	if mime != "" {
		return false
	}
	name := strings.ToLower(strings.TrimSpace(att.Name))
	for _, ext := range []string{".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".heic", ".heif", ".avif"} {
		if strings.HasSuffix(name, ext) {
			return true
		}
	}
	return false
}

// AttachmentTokenAllowance estimates the prompt token allowance consumed by current-turn attachments
// (8,192 tokens per image, 4,096 tokens per non-image file).
func AttachmentTokenAllowance(attachments []TurnAttachment) int {
	total := 0
	for _, att := range attachments {
		if isImageAttachment(att) {
			total += HandoffImageAttachmentTokens
		} else {
			total += HandoffFileAttachmentTokens
		}
	}
	return total
}

// jsonStringByteLen returns the UTF-8 byte length of s when encoded as a JSON string
// (matching JavaScript Buffer.byteLength(JSON.stringify(s))).
func jsonStringByteLen(s string) int {
	n := 2 // surrounding quotes
	for i := 0; i < len(s); i++ {
		b := s[i]
		switch b {
		case '"', '\\', '\b', '\f', '\n', '\r', '\t':
			n += 2
		default:
			if b < 0x20 {
				n += 6 // \u00XX
			} else {
				n++
			}
		}
	}
	return n
}

// ComputeHandoffBudget computes the available handoff budget using the target model's context window,
// subtracting native occupancy, current prompt JSON bytes, attachment token allowance, and a work
// reserve (max(16_000, ceil(window/4)) capped at ceil(window/2)), clamped to the configured cap.
// One UTF-8 byte/rune per remaining token keeps the context window reservation pessimistic.
func ComputeHandoffBudget(input HandoffBudgetInput) int {
	var capLimit int
	switch {
	case input.ByteCap > 0 && input.TokenCap > 0:
		capLimit = min(input.ByteCap, HandoffByteCap(input.TokenCap))
	case input.ByteCap > 0:
		capLimit = input.ByteCap
	default:
		capLimit = HandoffByteCap(input.TokenCap)
	}

	window := input.ModelContextWindow
	if window <= 0 {
		window = DefaultHandoffWindowTokens
	}
	if input.AutoCompactThreshold > 0 && input.AutoCompactThreshold < window {
		window = input.AutoCompactThreshold
	}

	native := max(0, input.NativeContextTokens)
	current := jsonStringByteLen(input.CurrentPrompt) + AttachmentTokenAllowance(input.Attachments)

	// A measured native session keeps compacting on its own, so it needs room for one turn, not a
	// quarter of its window. Small windows would otherwise reserve all of themselves for work.
	quarterWindow := 0
	if !input.HasMeasuredNativeUsage {
		quarterWindow = (window + 3) / 4
	}
	workReserve := min(max(HandoffMinWorkReserveTokens, quarterWindow), (window+1)/2)

	available := window - native - current - workReserve
	if available <= 0 {
		return 0
	}
	return min(capLimit, available)
}

// ResolveModelContextWindow resolves the target model's context_window (in tokens) from probed
// AgentProviderInstance models. Returns 0 when unavailable so callers fall back to DefaultHandoffWindowTokens.
func ResolveModelContextWindow(
	providers []*model.AgentProviderInstance,
	providerInstanceID string,
	driverKind model.AgentDriverKind,
	modelID string,
) int {
	if len(providers) == 0 {
		return 0
	}
	lookupInProvider := func(p *model.AgentProviderInstance) int {
		if p == nil || len(p.Models) == 0 {
			return 0
		}
		target := strings.TrimSpace(modelID)
		if target != "" {
			for _, m := range p.Models {
				if m.ID == target && m.ContextWindow > 0 {
					return m.ContextWindow
				}
			}
			for _, m := range p.Models {
				if strings.EqualFold(m.ID, target) && m.ContextWindow > 0 {
					return m.ContextWindow
				}
			}
			return 0
		}
		for _, m := range p.Models {
			if m.IsDefault && m.ContextWindow > 0 {
				return m.ContextWindow
			}
		}
		if len(p.Models) == 1 && p.Models[0].ContextWindow > 0 {
			return p.Models[0].ContextWindow
		}
		return 0
	}

	if providerInstanceID != "" {
		for _, p := range providers {
			if p != nil && p.Id == providerInstanceID && (driverKind == "" || p.DriverKind == driverKind) {
				if w := lookupInProvider(p); w > 0 {
					return w
				}
				break
			}
		}
	}

	if driverKind != "" {
		for _, p := range providers {
			if p != nil && p.DriverKind == driverKind && p.Enabled {
				if w := lookupInProvider(p); w > 0 {
					return w
				}
			}
		}
		for _, p := range providers {
			if p != nil && p.DriverKind == driverKind {
				if w := lookupInProvider(p); w > 0 {
					return w
				}
			}
		}
	}

	return 0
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

// TruncateCommandOutputTail keeps the tail of command output (where test verdicts, exit
// summaries, and stack traces live) within maxRunes UTF-8 runes, prefixing truncated output
// with "[truncated]\n" and preserving valid UTF-8 boundaries.
func TruncateCommandOutputTail(output string, maxRunes int) (string, bool) {
	if output == "" {
		return "", false
	}
	if !utf8.ValidString(output) {
		output = strings.ToValidUTF8(output, "")
	}
	if maxRunes <= 0 {
		return "", output != ""
	}
	if utf8.RuneCountInString(output) <= maxRunes {
		return output, false
	}
	byteStart := len(output)
	for kept := 0; kept < maxRunes && byteStart > 0; kept++ {
		_, size := utf8.DecodeLastRuneInString(output[:byteStart])
		byteStart -= size
	}
	return handoffCommandTruncationPrefix + output[byteStart:], true
}

// redactAndTruncateCommandOutput redacts secrets in command output and keeps at most the last
// maxRunes UTF-8 runes (prefixed with "[truncated]\n" when trimmed). For very large outputs,
// it bounds redaction to a generous lookbehind window before the kept tail (expanding backward
// to capture any PEM private key header whose closing marker falls inside the tail) so
// megabyte-scale command logs stay fast without leaking secrets across the cut boundary.
func redactAndTruncateCommandOutput(rawOut string, maxRunes int) (string, bool) {
	if rawOut == "" {
		return "", false
	}
	if !utf8.ValidString(rawOut) {
		rawOut = strings.ToValidUTF8(rawOut, "")
	}
	if maxRunes <= 0 {
		return "", rawOut != ""
	}
	preTruncated := false
	window := rawOut
	lookbehindLimit := maxRunes + commandRedactLookbehindRunes
	if utf8.RuneCountInString(rawOut) > lookbehindLimit {
		byteStart := len(rawOut)
		for kept := 0; kept < lookbehindLimit && byteStart > 0; kept++ {
			_, size := utf8.DecodeLastRuneInString(rawOut[:byteStart])
			byteStart -= size
		}
		if strings.Contains(rawOut[byteStart:], "PRIVATE KEY-----") &&
			!strings.Contains(rawOut[byteStart:], "-----BEGIN ") {
			if beginIdx := strings.LastIndex(rawOut[:byteStart], "-----BEGIN "); beginIdx >= 0 {
				byteStart = beginIdx
			}
		}
		window = rawOut[byteStart:]
		preTruncated = true
	}

	redacted := RedactSecrets(window)
	capped, wasTrunc := TruncateCommandOutputTail(redacted, maxRunes)
	if !wasTrunc && preTruncated && capped != "" {
		return handoffCommandTruncationPrefix + capped, true
	}
	return capped, wasTrunc || preTruncated
}

func isStoreNotFound(err error) bool {
	if err == nil {
		return false
	}
	var nf *store.ErrNotFound
	return errors.As(err, &nf)
}

type extractedCommandOutput struct {
	summaryIdx   int // index in toolSummaries if present, or -1 if beyond maxToolSummariesPerRun
	header       string
	output       string // redacted and tail-truncated to MaxCommandOutputRunes
	wasTruncated bool
}

type extractedRunTools struct {
	summaries      []string
	lastFileChange string
	commandOutputs []extractedCommandOutput
}

type extractedHandoffTurn struct {
	role            string
	runID           string
	status          string
	baseText        string
	topicExcerpt    string
	toolSummaries   []string
	lastFileChange  string
	commandOutputs  []extractedCommandOutput
	hasConversation bool
}

// deduplicateHandoffTurnRunIDs clears repeated consecutive RunIDs across adjacent turns from
// the same run so serialized handoffs avoid repeating redundant run IDs.
func deduplicateHandoffTurnRunIDs(turns []HandoffTurn) {
	prevRunID := ""
	for i := range turns {
		if turns[i].RunID == "" {
			continue
		}
		if turns[i].RunID == prevRunID {
			turns[i].RunID = ""
		} else {
			prevRunID = turns[i].RunID
		}
	}
}

// BuildContextHandoff reconstructs portable conversation context from PostgreSQL (runs, posts,
// and structured turn items) when switching harness drivers, recovering a lost native session,
// or handling pod recreation / environment resets.
//
// Returns (nil, nil) if the thread has no completed/terminal turns with recoverable content
// or if the effective handoff budget cannot even accommodate the runner framing overhead.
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

	effectiveBudget := ComputeHandoffBudget(HandoffBudgetInput{
		TokenCap:               opts.TokenCap,
		ByteCap:                opts.MaxRuneBudget,
		ModelContextWindow:     opts.ModelContextWindow,
		AutoCompactThreshold:   opts.AutoCompactThreshold,
		NativeContextTokens:    opts.NativeContextTokens,
		HasMeasuredNativeUsage: opts.HasMeasuredNativeUsage,
		CurrentPrompt:          opts.CurrentPrompt,
		Attachments:            opts.Attachments,
	})

	// If the effective budget cannot even fit the runner prompt framing overhead, return (nil, nil)
	// so the rendered prompt invariant `renderedRuneCount(handoff) <= effectiveBudget` holds strictly.
	contentBudget := effectiveBudget - handoffHeaderOverheadRunes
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

		var runTools extractedRunTools
		if opts.IncludeToolSummaries && len(items) > 0 {
			runTools = extractRunTools(items, opts.MaxCommandOutputRunes)
		}

		if userMsg != "" {
			// Always redact BEFORE collapsing/truncating.
			sanitizedUser := RedactSecrets(userMsg)
			topic, _ := truncateHandoffRunes(collapseWhitespace(sanitizedUser), maxSummaryTopicRunes)
			extracted = append(extracted, extractedHandoffTurn{
				role:            "user",
				runID:           r.Id,
				status:          string(r.Status),
				baseText:        sanitizedUser,
				topicExcerpt:    topic,
				hasConversation: true,
			})
		}

		if assistantMsg != "" || len(runTools.summaries) > 0 {
			// Always redact BEFORE combining/truncating.
			sanitizedAssistant := RedactSecrets(assistantMsg)
			extracted = append(extracted, extractedHandoffTurn{
				role:            "assistant",
				runID:           r.Id,
				status:          string(r.Status),
				baseText:        sanitizedAssistant,
				toolSummaries:   runTools.summaries,
				lastFileChange:  runTools.lastFileChange,
				commandOutputs:  runTools.commandOutputs,
				hasConversation: sanitizedAssistant != "",
			})
		}
	}

	if len(extracted) == 0 {
		return nil, nil
	}

	// Track the most recent file_change across all inspected runs so it is never lost
	// in a crowded handoff even when followed by many conversation turns or commands.
	latestFileChangeIdx := -1
	latestFileChangeSummary := ""
	for i := len(extracted) - 1; i >= 0; i-- {
		if extracted[i].lastFileChange != "" {
			latestFileChangeIdx = i
			latestFileChangeSummary = extracted[i].lastFileChange
			break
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

	// Candidate window of up to MaxRecentTurns newest entries.
	startIdx := 0
	if len(extracted) > opts.MaxRecentTurns {
		startIdx = len(extracted) - opts.MaxRecentTurns
	}
	olderOmitted := extracted[:startIdx]
	window := extracted[startIdx:]

	anyTruncated := skippedOldRuns > 0 || len(olderOmitted) > 0

	// Build base content (conversation + compact tool summaries, without verbose command outputs)
	// clamped cleanly to MaxTurnContentRunes. Protect the latest file_change summary from truncation.
	baseContents := make([]string, len(window))
	baseTruncated := make([]bool, len(window))
	for i, item := range window {
		if item.role == "user" {
			clamped, trunc := truncateHandoffRunes(item.baseText, opts.MaxTurnContentRunes)
			baseContents[i] = clamped
			baseTruncated[i] = trunc
		} else {
			mustKeep := ""
			if startIdx+i == latestFileChangeIdx {
				mustKeep = latestFileChangeSummary
			}
			clamped, trunc := clampAssistantBaseContent(item.baseText, item.toolSummaries, mustKeep, opts.MaxTurnContentRunes)
			baseContents[i] = clamped
			baseTruncated[i] = trunc
		}
		if baseTruncated[i] {
			anyTruncated = true
		}
	}

	// If the latest file_change occurred before the MaxRecentTurns window, preserve it explicitly in Summary.
	windowSummaryFileChange := ""
	if latestFileChangeSummary != "" && latestFileChangeIdx < startIdx {
		windowSummaryFileChange = latestFileChangeSummary
	}
	summary := buildHandoffSummary(safeTitle, wireReason, triggerLabel, totalMessages, olderOmitted, skippedOldRuns, windowSummaryFileChange)
	summaryRunes := utf8.RuneCountInString(summary)

	baseWindowCost := 0
	for i := range window {
		baseWindowCost += utf8.RuneCountInString(baseContents[i]) + handoffTurnOverheadRunes
	}

	// Pass 1: All conversation turns in the candidate window fit within contentBudget!
	// Prioritize conversation turns first, then attach tail-truncated command outputs newest-first
	// into the remaining budget so verbose command output can never crowd out conversation turns.
	if summaryRunes+baseWindowCost <= contentBudget {
		finalContents := make([]string, len(window))
		copy(finalContents, baseContents)

		remaining := contentBudget - summaryRunes - baseWindowCost
		attachedByTurn := make([]map[int]string, len(window))
		turnRunes := make([]int, len(window))
		for i := range window {
			turnRunes[i] = utf8.RuneCountInString(baseContents[i])
		}

		cmdTruncated := attachCommandOutputsNewestFirst(
			window,
			baseTruncated,
			nil, // all window turns are selected
			turnRunes,
			attachedByTurn,
			opts.MaxTurnContentRunes,
			&remaining,
		)
		if cmdTruncated {
			anyTruncated = true
		}

		for i, item := range window {
			if len(attachedByTurn[i]) > 0 {
				finalContents[i] = renderAssistantWithCommandOutputs(item.baseText, item.toolSummaries, item.commandOutputs, attachedByTurn[i])
			}
		}

		recent := make([]HandoffTurn, 0, len(window))
		for i, item := range window {
			recent = append(recent, HandoffTurn{
				Role:    item.role,
				Content: finalContents[i],
				RunID:   item.runID,
				Status:  item.status,
			})
		}
		deduplicateHandoffTurnRunIDs(recent)

		totalOmitted := len(olderOmitted) + skippedOldMessages
		return &ContextHandoff{
			Reason:       wireReason,
			Summary:      summary,
			RecentTurns:  recent,
			OmittedTurns: totalOmitted,
			Truncated:    anyTruncated,
		}, nil
	}

	// Pass 2: Over contentBudget even without verbose command outputs — reserve space for structured
	// Summary and pack turns by priority:
	//   1. Latest turn (anchor at tail, truncated only if needed to fit)
	//   2. Latest user turn and latest assistant conversation turn
	//   3. Latest file_change in window (full turn if fits, else compact [file_change] summary)
	//   4. First user turn in window (original task constraints)
	//   5. Remaining conversation turns (user/assistant prose), newest-first
	//   6. Remaining tool-only turns, newest-first
	//   7. Tail-truncated command outputs on already-selected turns, newest-first
	anyTruncated = true
	summaryReserve := min(contentBudget/3, 4000)
	if contentBudget >= 600 && summaryReserve < 200 {
		summaryReserve = 200
	}
	if summaryReserve > contentBudget {
		summaryReserve = contentBudget
	}
	turnsBudget := contentBudget - summaryReserve

	selected := make([]bool, len(window))
	selectedContents := make([]string, len(window))
	selectedTurnRunes := make([]int, len(window))
	selectedCanAttachCmd := make([]bool, len(window))
	usedTurnBudget := 0
	selectedCount := 0

	trySelect := func(idx int, content string, canAttachCmd bool) bool {
		if idx < 0 || idx >= len(window) || selected[idx] {
			return false
		}
		r := utf8.RuneCountInString(content)
		cost := r + handoffTurnOverheadRunes
		if usedTurnBudget+cost > turnsBudget {
			return false
		}
		selected[idx] = true
		selectedContents[idx] = content
		selectedTurnRunes[idx] = r
		selectedCanAttachCmd[idx] = canAttachCmd
		usedTurnBudget += cost
		selectedCount++
		return true
	}

	trySelectBase := func(idx int) bool {
		if idx < 0 || idx >= len(window) {
			return false
		}
		return trySelect(idx, baseContents[idx], !baseTruncated[idx])
	}

	// Priority 1: Latest turn (with fallback truncation so the newest turn survives tiny budgets).
	lastIdx := len(window) - 1
	if !trySelectBase(lastIdx) && turnsBudget > handoffTurnOverheadRunes {
		trimmed, _ := truncateHandoffRunes(baseContents[lastIdx], turnsBudget-handoffTurnOverheadRunes)
		trySelect(lastIdx, trimmed, false)
	}

	// Priority 2: Latest user turn and latest assistant conversation turn.
	for i := len(window) - 1; i >= 0; i-- {
		if window[i].role == "user" {
			trySelectBase(i)
			break
		}
	}
	for i := len(window) - 1; i >= 0; i-- {
		if window[i].role == "assistant" && window[i].hasConversation {
			trySelectBase(i)
			break
		}
	}

	// Priority 3: Guarantee the latest file_change in the candidate window survives crowded handoffs.
	if latestFileChangeIdx >= startIdx {
		winFCIdx := latestFileChangeIdx - startIdx
		if !selected[winFCIdx] {
			if !trySelectBase(winFCIdx) {
				compactFC := formatAssistantHandoffContent("", []string{latestFileChangeSummary})
				compactFC, _ = truncateHandoffRunes(compactFC, opts.MaxTurnContentRunes)
				trySelect(winFCIdx, compactFC, false)
			}
		}
	}

	// Priority 4: First user turn in window (preserves original constraints when space allows).
	for i := 0; i < len(window); i++ {
		if window[i].role == "user" {
			trySelectBase(i)
			break
		}
	}

	// Priority 5: Remaining conversation turns, newest-first.
	for i := len(window) - 1; i >= 0; i-- {
		if window[i].hasConversation {
			trySelectBase(i)
		}
	}

	// Priority 6: Remaining tool-only turns, newest-first.
	for i := len(window) - 1; i >= 0; i-- {
		if !window[i].hasConversation {
			trySelectBase(i)
		}
	}

	// Priority 7: Attach tail-truncated command outputs to selected turns with remaining budget.
	remainingTurnBudget := turnsBudget - usedTurnBudget
	if remainingTurnBudget > 0 {
		attachedByTurn := make([]map[int]string, len(window))
		canAttach := make([]bool, len(window))
		for i := range window {
			canAttach[i] = selected[i] && selectedCanAttachCmd[i]
		}
		beforeRem := remainingTurnBudget
		attachCommandOutputsNewestFirst(
			window,
			baseTruncated,
			canAttach,
			selectedTurnRunes,
			attachedByTurn,
			opts.MaxTurnContentRunes,
			&remainingTurnBudget,
		)
		usedTurnBudget += beforeRem - remainingTurnBudget
		for i, item := range window {
			if len(attachedByTurn[i]) > 0 {
				selectedContents[i] = renderAssistantWithCommandOutputs(item.baseText, item.toolSummaries, item.commandOutputs, attachedByTurn[i])
			}
		}
	}

	// Assemble selected turns in original chronological order and deduplicate consecutive RunIDs.
	recent := make([]HandoffTurn, 0, selectedCount)
	omittedAll := make([]extractedHandoffTurn, 0, len(extracted)-selectedCount)
	omittedAll = append(omittedAll, olderOmitted...)
	for i, item := range window {
		if selected[i] {
			recent = append(recent, HandoffTurn{
				Role:    item.role,
				Content: selectedContents[i],
				RunID:   item.runID,
				Status:  item.status,
			})
		} else {
			omittedAll = append(omittedAll, item)
		}
	}
	deduplicateHandoffTurnRunIDs(recent)

	latestFCIncluded := latestFileChangeIdx >= startIdx &&
		selected[latestFileChangeIdx-startIdx] &&
		strings.Contains(selectedContents[latestFileChangeIdx-startIdx], latestFileChangeSummary)
	preservedSummaryFC := ""
	if latestFileChangeSummary != "" && !latestFCIncluded {
		preservedSummaryFC = latestFileChangeSummary
	}

	totalOmitted := len(omittedAll) + skippedOldMessages
	summary = buildHandoffSummary(safeTitle, wireReason, triggerLabel, totalMessages, omittedAll, skippedOldRuns, preservedSummaryFC)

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

// attachCommandOutputsNewestFirst attaches tail-truncated command outputs to eligible turns
// (newest command first) while respecting both the per-turn MaxTurnContentRunes cap and the
// shared remaining handoff budget. Returns true if any command output was truncated or dropped.
func attachCommandOutputsNewestFirst(
	window []extractedHandoffTurn,
	baseTruncated []bool,
	eligible []bool,
	turnRunes []int,
	attachedByTurn []map[int]string,
	maxTurnRunes int,
	remainingBudget *int,
) bool {
	anyTruncated := false
	prefixRunes := utf8.RuneCountInString(handoffCommandTruncationPrefix)

	for i := len(window) - 1; i >= 0; i-- {
		item := window[i]
		if len(item.commandOutputs) == 0 {
			continue
		}
		if baseTruncated[i] || (eligible != nil && !eligible[i]) {
			anyTruncated = true
			continue
		}

		for cIdx := len(item.commandOutputs) - 1; cIdx >= 0; cIdx-- {
			co := item.commandOutputs[cIdx]
			if co.output == "" {
				continue
			}

			framingRunes := 1 // "\n" inserted directly beneath its existing "- [command] ..." summary line
			if co.summaryIdx < 0 {
				// Command summary exceeded maxToolSummariesPerRun; append "- <header>\n" too.
				framingRunes = 4 + utf8.RuneCountInString(co.header)
			}

			turnRoom := maxTurnRunes - turnRunes[i]
			avail := min(turnRoom, *remainingBudget) - framingRunes
			outRunes := utf8.RuneCountInString(co.output)

			var fitted string
			if outRunes <= avail {
				fitted = co.output
				if co.wasTruncated {
					anyTruncated = true
				}
			} else if avail >= prefixRunes+minCommandOutputTailRunes {
				rawForTail := co.output
				if co.wasTruncated {
					rawForTail = strings.TrimPrefix(rawForTail, handoffCommandTruncationPrefix)
				}
				fitted, _ = TruncateCommandOutputTail(rawForTail, avail-prefixRunes)
				anyTruncated = true
			} else {
				anyTruncated = true
				continue
			}

			delta := framingRunes + utf8.RuneCountInString(fitted)
			if delta > *remainingBudget || turnRunes[i]+delta > maxTurnRunes {
				anyTruncated = true
				continue
			}

			if attachedByTurn[i] == nil {
				attachedByTurn[i] = make(map[int]string)
			}
			attachedByTurn[i][cIdx] = fitted
			turnRunes[i] += delta
			*remainingBudget -= delta
		}
	}

	return anyTruncated
}

func clampAssistantBaseContent(baseText string, toolSummaries []string, mustKeepSummary string, maxRunes int) (string, bool) {
	full := formatAssistantHandoffContent(baseText, toolSummaries)
	if utf8.RuneCountInString(full) <= maxRunes {
		return full, false
	}
	if mustKeepSummary != "" && baseText != "" {
		toolsBlock := formatAssistantHandoffContent("", []string{mustKeepSummary})
		overhead := utf8.RuneCountInString("\n\n" + toolsBlock)
		markerRunes := utf8.RuneCountInString(handoffTruncationMarker)
		if maxRunes > overhead+markerRunes+20 {
			trimmedBase, _ := truncateHandoffRunes(baseText, maxRunes-overhead)
			return trimmedBase + "\n\n" + toolsBlock, true
		}
	}
	return truncateHandoffRunes(full, maxRunes)
}

func renderAssistantWithCommandOutputs(
	assistantMsg string,
	toolSummaries []string,
	cmdOutputs []extractedCommandOutput,
	attached map[int]string,
) string {
	if len(attached) == 0 {
		return formatAssistantHandoffContent(assistantMsg, toolSummaries)
	}

	bySummaryIdx := make(map[int][]string)
	var extraCmdIdxs []int
	for cIdx, co := range cmdOutputs {
		out, ok := attached[cIdx]
		if !ok {
			continue
		}
		if co.summaryIdx >= 0 && co.summaryIdx < len(toolSummaries) {
			bySummaryIdx[co.summaryIdx] = append(bySummaryIdx[co.summaryIdx], out)
		} else {
			extraCmdIdxs = append(extraCmdIdxs, cIdx)
		}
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
		for _, out := range bySummaryIdx[i] {
			b.WriteByte('\n')
			b.WriteString(out)
		}
	}
	for _, cIdx := range extraCmdIdxs {
		if len(toolSummaries) > 0 {
			b.WriteByte('\n')
		}
		b.WriteString("- ")
		b.WriteString(cmdOutputs[cIdx].header)
		b.WriteByte('\n')
		b.WriteString(attached[cIdx])
	}
	return b.String()
}

func buildHandoffSummary(
	safeTitle string,
	wireReason string,
	triggerLabel string,
	totalTurns int,
	omitted []extractedHandoffTurn,
	skippedOldRuns int,
	preservedFileChange string,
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
		if preservedFileChange != "" {
			b.WriteString("\nLatest file change: ")
			b.WriteString(preservedFileChange)
		}
		return b.String()
	}

	if skippedOldRuns > 0 {
		fmt.Fprintf(&b, " %d earlier message(s) omitted (including %d older run(s) beyond window) and summarized below.", totalOmitted, skippedOldRuns)
	} else {
		fmt.Fprintf(&b, " %d earlier message(s) omitted and summarized below.", totalOmitted)
	}

	if preservedFileChange != "" {
		b.WriteString("\nLatest file change: ")
		b.WriteString(preservedFileChange)
	}

	topics := make([]string, 0, maxSummaryTopics)
	tools := make([]string, 0, maxSummaryToolHighlights)
	seenTools := make(map[string]struct{})
	if preservedFileChange != "" {
		seenTools[preservedFileChange] = struct{}{}
	}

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

func extractRunTools(items []*model.AgentTurnItem, maxCommandOutputRunes int) extractedRunTools {
	res := extractedRunTools{
		summaries: make([]string, 0),
	}
	omittedItems := 0
	isFileChangeSummary := make([]bool, 0, maxToolSummariesPerRun)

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

		isFC := item.Kind == model.AgentTurnItemKindFileChange || string(item.Kind) == "diff"
		if isFC {
			res.lastFileChange = line
		}

		summaryIdx := -1
		if len(res.summaries) < maxToolSummariesPerRun {
			summaryIdx = len(res.summaries)
			res.summaries = append(res.summaries, line)
			isFileChangeSummary = append(isFileChangeSummary, isFC)
		} else if isFC {
			// Ensure the latest file_change in a busy run is never silently dropped by maxToolSummariesPerRun.
			replaceIdx := len(res.summaries) - 1
			for idx := len(res.summaries) - 1; idx >= 0; idx-- {
				if !isFileChangeSummary[idx] {
					replaceIdx = idx
					break
				}
			}
			for cIdx := range res.commandOutputs {
				if res.commandOutputs[cIdx].summaryIdx == replaceIdx {
					res.commandOutputs[cIdx].summaryIdx = -1
				}
			}
			res.summaries[replaceIdx] = line
			isFileChangeSummary[replaceIdx] = true
			summaryIdx = replaceIdx
			omittedItems++
		} else {
			omittedItems++
		}

		if item.Kind == model.AgentTurnItemKindCommand {
			rawOut := extractCommandOutputText(item.Payload)
			if rawOut != "" {
				cappedOut, wasTrunc := redactAndTruncateCommandOutput(rawOut, maxCommandOutputRunes)
				if cappedOut != "" {
					res.commandOutputs = append(res.commandOutputs, extractedCommandOutput{
						summaryIdx:   summaryIdx,
						header:       line,
						output:       cappedOut,
						wasTruncated: wasTrunc,
					})
				}
			}
		}
	}

	if omittedItems > 0 {
		res.summaries = append(res.summaries, fmt.Sprintf("(+%d more tool/action items)", omittedItems))
	}
	return res
}

func extractCommandOutputText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var p struct {
		Output           json.RawMessage `json:"output"`
		AggregatedOutput json.RawMessage `json:"aggregated_output"`
		Stdout           json.RawMessage `json:"stdout"`
		Stderr           json.RawMessage `json:"stderr"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return ""
	}
	if s := decodeJSONTextField(p.Output); strings.TrimSpace(s) != "" {
		return s
	}
	if s := decodeJSONTextField(p.AggregatedOutput); strings.TrimSpace(s) != "" {
		return s
	}
	stdout := decodeJSONTextField(p.Stdout)
	stderr := decodeJSONTextField(p.Stderr)
	if strings.TrimSpace(stdout) != "" && strings.TrimSpace(stderr) != "" {
		return stdout + "\n" + stderr
	}
	if strings.TrimSpace(stdout) != "" {
		return stdout
	}
	if strings.TrimSpace(stderr) != "" {
		return stderr
	}
	return ""
}

func decodeJSONTextField(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	return ""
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
			Input    string `json:"input"`
			ExitCode *int   `json:"exit_code"`
		}
		_ = json.Unmarshal(item.Payload, &p)
		label := strings.TrimSpace(RedactSecrets(p.Command))
		if label == "" {
			label = strings.TrimSpace(RedactSecrets(p.Input))
		}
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
