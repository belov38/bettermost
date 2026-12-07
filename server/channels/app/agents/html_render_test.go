// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

func TestHTMLArtifactStoreValidationAndSizeCaps(t *testing.T) {
	st := NewHTMLArtifactStore(HTMLArtifactStoreConfig{
		MaxArtifactBytes: 256,
		MaxEntries:       10,
		MaxTotalBytes:    1024,
	})

	// Reject nil artifact
	_, err := st.Put(nil)
	require.ErrorIs(t, err, ErrHTMLArtifactInvalid)

	// Reject empty / whitespace-only HTML
	_, err = st.Put(&HTMLArtifact{HTML: "   \n\t  ", Title: "Empty"})
	require.ErrorIs(t, err, ErrHTMLArtifactEmpty)

	// Reject oversized HTML (> 256 bytes)
	oversized := "<div>" + strings.Repeat("a", 260) + "</div>"
	_, err = st.Put(&HTMLArtifact{HTML: oversized, Title: "Too Big"})
	require.ErrorIs(t, err, ErrHTMLArtifactTooLarge)

	// Reject forbidden <meta http-equiv="refresh">
	_, err = st.Put(&HTMLArtifact{
		HTML:  `<meta http-equiv="refresh" content="0;url=https://evil.example"><p>hi</p>`,
		Title: "Bad Redirect",
	})
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden)

	// Reject inline and external <script> tags
	_, err = st.Put(&HTMLArtifact{
		HTML:  `<script>alert(1)</script><p>hi</p>`,
		Title: "Inline Script",
	})
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden)

	_, err = st.Put(&HTMLArtifact{
		HTML:  `<script src="https://evil.example/payload.js"></script><p>hi</p>`,
		Title: "External Script",
	})
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden)

	// Reject on* event handlers, forms, external links, and embeds
	forbiddenSamples := []string{
		`<div onclick="alert(1)">click</div>`,
		`<form action="https://evil.example"><button>go</button></form>`,
		`<a href="https://evil.example/exfil?q=secret">Read more</a>`,
		`<a href="javascript:alert(1)">js</a>`,
		`<a href="data:text/html;base64,PHNjcmlwdD4=">data</a>`,
		`<base href="https://evil.example/">`,
		`<iframe src="https://evil.example"></iframe>`,
		`<object data="https://evil.example/a.swf"></object>`,
		`<embed src="https://evil.example/a.swf">`,
		`<applet code="Evil.class"></applet>`,
		`<img src="https://evil.example/pixel.png">`,
		`<style>@import url("https://evil.example/a.css");</style><p>hi</p>`,
	}
	for _, sample := range forbiddenSamples {
		_, err = st.Put(&HTMLArtifact{HTML: sample, Title: "Forbidden"})
		require.ErrorIs(t, err, ErrHTMLArtifactForbidden, "sample must be rejected: %s", sample)
	}

	// Accept valid self-contained declarative HTML right at the cap
	validPrefix := "<div>"
	validSuffix := "</div>"
	exact := validPrefix + strings.Repeat("x", 256-len(validPrefix)-len(validSuffix)) + validSuffix
	require.Len(t, exact, 256)

	stored, err := st.Put(&HTMLArtifact{
		ThreadID:    "th1",
		RunID:       "run1",
		OwnerUserID: "user1",
		ChannelID:   "ch1",
		Title:       "  Q3   KPI\nDashboard  ",
		HTML:        exact,
		Width:       50,   // clamped to min
		Height:      5000, // clamped to max
	})
	require.NoError(t, err)
	assert.NotEmpty(t, stored.ID)
	assert.Equal(t, "Q3 KPI Dashboard", stored.Title)
	assert.Equal(t, HTMLArtifactMinWidth, stored.Width)
	assert.Equal(t, HTMLArtifactMaxHeight, stored.Height)
	assert.Equal(t, 1, st.Len())
	assert.Equal(t, 256, st.TotalBytes())

	// Mutating returned copy must not affect stored artifact
	stored.Title = "Mutated"
	fetched, ok := st.Get(stored.ID)
	require.True(t, ok)
	assert.Equal(t, "Q3 KPI Dashboard", fetched.Title)
}

func TestHTMLArtifactStoreLRUEvictionAndTTL(t *testing.T) {
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	st := NewHTMLArtifactStore(HTMLArtifactStoreConfig{
		MaxArtifactBytes: 1024,
		MaxEntries:       3,
		MaxTotalBytes:    4096,
		TTL:              10 * time.Minute,
		Now:              func() time.Time { return now },
	})

	a1, err := st.Put(&HTMLArtifact{ID: "art1", HTML: "<p>one</p>", Title: "One"})
	require.NoError(t, err)
	a2, err := st.Put(&HTMLArtifact{ID: "art2", HTML: "<p>two</p>", Title: "Two"})
	require.NoError(t, err)
	a3, err := st.Put(&HTMLArtifact{ID: "art3", HTML: "<p>three</p>", Title: "Three"})
	require.NoError(t, err)

	// Touch art1 so art2 becomes least-recently-used
	_, ok := st.Get(a1.ID)
	require.True(t, ok)

	// Adding art4 must evict art2 (LRU), keeping art1, art3, art4
	_, err = st.Put(&HTMLArtifact{ID: "art4", HTML: "<p>four</p>", Title: "Four"})
	require.NoError(t, err)
	assert.Equal(t, 3, st.Len())
	_, ok = st.Get(a2.ID)
	assert.False(t, ok, "LRU entry art2 should have been evicted")
	_, ok = st.Get(a1.ID)
	assert.True(t, ok)
	_, ok = st.Get(a3.ID)
	assert.True(t, ok)

	// Advance clock past TTL -> entries expire lazily on Get and eagerly on PurgeExpired
	now = now.Add(11 * time.Minute)
	_, ok = st.Get(a1.ID)
	assert.False(t, ok, "expired entry should not be returned")
	purged := st.PurgeExpired()
	assert.Equal(t, 2, purged)
	assert.Equal(t, 0, st.Len())
	assert.Equal(t, 0, st.TotalBytes())
}

func TestHTMLArtifactStoreTotalBytesEvictionAndConcurrency(t *testing.T) {
	st := NewHTMLArtifactStore(HTMLArtifactStoreConfig{
		MaxArtifactBytes: 100,
		MaxEntries:       100,
		MaxTotalBytes:    150,
	})

	_, err := st.Put(&HTMLArtifact{ID: "b1", HTML: "<p>" + strings.Repeat("a", 70) + "</p>"}) // 77 bytes
	require.NoError(t, err)
	_, err = st.Put(&HTMLArtifact{ID: "b2", HTML: "<p>" + strings.Repeat("b", 70) + "</p>"}) // 77 bytes -> total 154 > 150, evicts b1
	require.NoError(t, err)

	assert.Equal(t, 1, st.Len())
	assert.LessOrEqual(t, st.TotalBytes(), 150)
	_, ok := st.Get("b1")
	assert.False(t, ok)
	_, ok = st.Get("b2")
	assert.True(t, ok)

	// Concurrent safety smoke test
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("conc-%d", idx)
			_, _ = st.Put(&HTMLArtifact{ID: id, HTML: "<p>hello</p>", OwnerUserID: "u1"})
			_, _ = st.Get(id)
			_, _ = st.GetForUser(id, "u1", nil)
		}(i)
	}
	wg.Wait()
}

func TestHTMLArtifactAccessControl(t *testing.T) {
	st := NewHTMLArtifactStore(HTMLArtifactStoreConfig{})
	channelArtifact, err := st.Put(&HTMLArtifact{
		ID:          "art_acl",
		OwnerUserID: "owner_1",
		ChannelID:   "chan_team",
		Title:       "Board Deck",
		HTML:        "<h1>Board Deck</h1>",
	})
	require.NoError(t, err)

	ownerOnlyArtifact, err := st.Put(&HTMLArtifact{
		ID:          "art_owner_only",
		OwnerUserID: "owner_1",
		ChannelID:   "",
		Title:       "Private Scratchpad",
		HTML:        "<p>Scratchpad</p>",
	})
	require.NoError(t, err)

	// Empty user ID -> fail-closed forbidden
	_, err = st.GetForUser(channelArtifact.ID, "", func(string) bool { return true })
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden)

	// Missing artifact -> not found
	_, err = st.GetForUser("does_not_exist", "owner_1", func(string) bool { return true })
	require.ErrorIs(t, err, ErrHTMLArtifactNotFound)

	// P1 regression: when ChannelID != "", EVEN the owner MUST have current channel read permission!
	_, err = st.GetForUser(channelArtifact.ID, "owner_1", nil)
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden, "owner with nil channel permission callback must be denied for channel-scoped artifact")

	_, err = st.GetForUser(channelArtifact.ID, "owner_1", func(string) bool { return false })
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden, "creator removed from channel must be denied")

	// Owner who still has read permission on channel -> allowed
	got, err := st.GetForUser(channelArtifact.ID, "owner_1", func(chID string) bool {
		return chID == "chan_team"
	})
	require.NoError(t, err)
	assert.Equal(t, channelArtifact.ID, got.ID)

	// Teammate with channel read permission -> allowed
	checkedChan := ""
	got, err = st.GetForUser(channelArtifact.ID, "teammate_2", func(chID string) bool {
		checkedChan = chID
		return chID == "chan_team"
	})
	require.NoError(t, err)
	assert.Equal(t, "chan_team", checkedChan)
	assert.Equal(t, channelArtifact.ID, got.ID)

	// Non-member without channel permission -> fail-closed forbidden
	_, err = st.GetForUser(channelArtifact.ID, "outsider_3", func(string) bool { return false })
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden)

	// Non-owner with nil permission callback -> fail-closed forbidden
	_, err = st.GetForUser(channelArtifact.ID, "outsider_3", nil)
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden)

	// Channel-less artifact -> strictly owner-only (even if canReadChannel returns true for another user)
	got, err = st.GetForUser(ownerOnlyArtifact.ID, "owner_1", nil)
	require.NoError(t, err)
	assert.Equal(t, ownerOnlyArtifact.ID, got.ID)

	_, err = st.GetForUser(ownerOnlyArtifact.ID, "teammate_2", func(string) bool { return true })
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden, "non-owner must never access channel-less artifact")
}

func TestHTMLPreviewValidationDiagnostics(t *testing.T) {
	t.Run("accepts declarative HTML, inline CSS, inline SVG, #anchors, details, radio tabs, and base64 data images", func(t *testing.T) {
		htmlDoc := `<!DOCTYPE html><html><head><title>Competitor Matrix</title><style>
.card{font-size:14px}
.check::before{content:"\2713"}
.tab-panel{display:none}
#t1:checked ~ .p1{display:block}
</style></head><body>
<nav><a href="#summary">Summary</a></nav>
<section id="summary">
  <input type="radio" name="tabs" id="t1" checked><label for="t1">Overview</label>
  <div class="tab-panel p1"><details open><summary>Highlights</summary><p>Growth +24%</p></details></div>
  <label><input type="checkbox" checked> Launch checklist item</label>
  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" alt="pixel">
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">
    <defs><linearGradient id="g1"><stop offset="0%" stop-color="#1c58d9"/></linearGradient></defs>
    <rect width="100" height="24" fill="url(#g1)"/>
    <use href="#g1"/>
  </svg>
</section></body></html>`
		res := ValidateHTMLArtifact(htmlDoc, "", 0, 0, DefaultHTMLValidationOptions())
		assert.True(t, res.Valid, "errors: %v", res.Errors)
		assert.Equal(t, "Competitor Matrix", res.Title)
		assert.Equal(t, len(htmlDoc), res.ByteSize)
		assert.Equal(t, HTMLArtifactDefaultHeight, res.Height)
		assert.False(t, res.HasScript)
		assert.True(t, res.HasStyle)
		assert.True(t, res.HasSVG)
		assert.Empty(t, res.Errors)
		assert.Empty(t, res.Warnings)
	})

	t.Run("rejects scripts, event handlers, meta refresh, forms, external links/images, noscript leaks, and CSS exfil", func(t *testing.T) {
		htmlDoc := `<meta http-equiv="REFRESH" content="1;url=https://phish.test">` +
			`<script>fetch("https://evil.test")</script>` +
			`<script src="https://cdn.evil.test/x.js"></script>` +
			`<div onclick="steal()" style="height:100vh;background:url(https://css.evil.test/t.png)">Hi</div>` +
			`<style>@import url("https://css.evil.test/a.css"); .x{background:\75rl(https://css.evil.test/esc.png)}</style>` +
			`<a href="https://nav.evil.test/exfil?secret=1">Click</a>` +
			`<a href="javascript:alert(1)">JS</a>` +
			`<a href="data:text/html;base64,PGh0bWw+">Data</a>` +
			`<form action="https://form.evil.test"><input name="x"></form>` +
			`<base href="https://base.evil.test/">` +
			`<iframe src="https://frame.evil.test"></iframe>` +
			`<img src="https://tracker.test/p.png">` +
			`<noscript><a href="https://noscript.evil.test/leak">Hidden</a></noscript>` +
			`<svg><a xlink:href="https://svg.evil.test/leak"><rect width="10" height="10"/></a></svg>`

		res := ValidateHTMLArtifact(htmlDoc, "Unsafe", 800, 500, DefaultHTMLValidationOptions())
		assert.False(t, res.Valid)
		assert.True(t, res.HasScript)
		joinedErrs := strings.Join(res.Errors, "\n")
		assert.Contains(t, joinedErrs, `meta http-equiv="refresh"`)
		assert.Contains(t, joinedErrs, "forbidden element <script>")
		assert.Contains(t, joinedErrs, `forbidden event handler attribute "onclick"`)
		assert.Contains(t, joinedErrs, "forbidden element <form>")
		assert.Contains(t, joinedErrs, "forbidden element <base>")
		assert.Contains(t, joinedErrs, "forbidden element <iframe>")
		assert.Contains(t, joinedErrs, "forbidden CSS @import")
		assert.Contains(t, joinedErrs, "forbidden URL in href on <a>")
		assert.Contains(t, res.ExternalResources, "https://cdn.evil.test/x.js")
		assert.Contains(t, res.ExternalResources, "https://tracker.test/p.png")
		assert.Contains(t, res.ExternalResources, "https://nav.evil.test/exfil?secret=1")
		assert.Contains(t, res.ExternalResources, "https://noscript.evil.test/leak")
		assert.Contains(t, res.ExternalResources, "https://svg.evil.test/leak")
		assert.Contains(t, res.ExternalResources, "https://css.evil.test/esc.png")
		assert.Contains(t, strings.Join(res.Warnings, "\n"), "100vh")
	})
}

func TestHTMLSanitizeDeclarativeHTML(t *testing.T) {
	dirty := `<style>.ok{color:var(--bm-accent);content:"\2713"}@import url("https://evil.test/a.css");.leak{background:url(https://evil.test/b.png)}</style>` +
		`<script>alert(1)</script>` +
		`<meta http-equiv="refresh" content="0;url=https://evil.test">` +
		`<form action="https://evil.test"><input value="secret"></form>` +
		`<iframe src="https://evil.test"></iframe>` +
		`<object data="https://evil.test/x"></object>` +
		`<embed src="https://evil.test/x">` +
		`<applet code="Evil"></applet>` +
		`<base href="https://evil.test/">` +
		`<div onclick="evil()" onmouseover="evil2()">` +
		`<a href="https://evil.test/steal" target="_top">External</a>` +
		`<a href="javascript:alert(1)">JS</a>` +
		`<a href="#section-1">Jump</a>` +
		`<img src="https://evil.test/track.png" alt="bad">` +
		`<img src="data:image/png;base64,iVBORw0KGgo=" alt="good">` +
		`<noscript><a href="https://evil.test/noscript">NoScript</a></noscript>` +
		`<details open><summary>KPI</summary><p>Safe</p></details>` +
		`</div>`

	cleaned := SanitizeDeclarativeHTML(dirty)
	lower := strings.ToLower(cleaned)

	assert.NotContains(t, lower, "<script")
	assert.NotContains(t, lower, "alert(1)")
	assert.NotContains(t, lower, "onclick")
	assert.NotContains(t, lower, "onmouseover")
	assert.NotContains(t, lower, "<form")
	assert.NotContains(t, lower, "<iframe")
	assert.NotContains(t, lower, "<object")
	assert.NotContains(t, lower, "<embed")
	assert.NotContains(t, lower, "<applet")
	assert.NotContains(t, lower, "<base")
	assert.NotContains(t, lower, "http-equiv")
	assert.NotContains(t, lower, "https://evil.test")
	assert.NotContains(t, lower, "javascript:")
	assert.NotContains(t, lower, "@import")
	assert.NotContains(t, lower, `target=`)

	// Safe declarative elements, #fragment anchors, and base64 data:image/* URIs survive intact
	assert.Contains(t, cleaned, `href="#section-1"`)
	assert.Contains(t, cleaned, `src="data:image/png;base64,iVBORw0KGgo="`)
	assert.Contains(t, cleaned, `<details open="">`)
	assert.Contains(t, cleaned, `<summary>KPI</summary>`)
	assert.Contains(t, cleaned, `.ok{color:var(--bm-accent);content:"\2713"}`)
}

func TestHTMLBuildSandboxedHTMLDocument(t *testing.T) {
	t.Run("wraps fragment with strict declarative CSP, light theme, and ZERO scripts", func(t *testing.T) {
		doc := BuildSandboxedHTMLDocument(&HTMLArtifact{
			ID:    `art_123</script><img onerror=alert(1)>`,
			Title: `Q4 <Sales> & "Growth"`,
			HTML:  `<div class="kpi"><h1>$4.2M</h1><a href="https://evil.test/exfil">link</a><script>alert(1)</script></div>`,
		}, "light")

		assert.Contains(t, doc, `http-equiv="Content-Security-Policy"`)
		assert.Contains(t, doc, `content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"`)
		assert.Contains(t, doc, `data-theme="light"`)
		assert.Contains(t, doc, `--bm-bg:#ffffff`)
		assert.Contains(t, doc, `<title>Q4 &lt;Sales&gt; &amp; &#34;Growth&#34;</title>`)
		// Zero JavaScript, zero postMessage bootstrap, zero external links
		assert.NotContains(t, strings.ToLower(doc), "<script")
		assert.NotContains(t, doc, `bm-html-height`)
		assert.NotContains(t, doc, `postMessage`)
		assert.NotContains(t, doc, `https://evil.test`)
		assert.NotContains(t, doc, `script-src`)
		assert.NotContains(t, doc, `allow-scripts`)
		assert.Contains(t, doc, `$4.2M`)
	})

	t.Run("injects inside existing head with dark theme and ignores head inside comment", func(t *testing.T) {
		htmlDoc := `<!DOCTYPE html><!-- <head>fake</head> --><html><head><style>.card{padding:8px}</style></head><body><meta http-equiv="refresh" content="0;url=https://x.test"><p>Dark KPI</p></body></html>`
		doc := BuildSandboxedHTMLDocument(&HTMLArtifact{
			ID:    "art_dark",
			Title: "Dark KPI",
			HTML:  htmlDoc,
		}, "dark")

		assert.Contains(t, doc, `data-theme="dark"`)
		assert.Contains(t, doc, `--bm-bg:#161922`)
		assert.NotContains(t, strings.ToLower(doc), `http-equiv="refresh"`)
		assert.NotContains(t, doc, `<!-- <head>fake</head> -->`)
		assert.NotContains(t, strings.ToLower(doc), `<script`)

		cspIdx := strings.Index(doc, `http-equiv="Content-Security-Policy"`)
		authorStyleIdx := strings.Index(doc, `.card{padding:8px}`)
		require.Greater(t, cspIdx, 0)
		require.Less(t, cspIdx, authorStyleIdx, "CSP and base styles must precede author styles")
	})
}

func TestHTMLRenderMCPToolHandlers(t *testing.T) {
	srv, st, _, _, env, thread, run, _ := setupMCPTest(t)

	defs := HTMLRenderToolDefinitions()
	require.Len(t, defs, 2)
	assert.Equal(t, "html_preview", defs[0].Name)
	assert.Equal(t, "html_render", defs[1].Name)
	assert.Contains(t, strings.ToLower(defs[0].Description), "declarative")
	assert.Contains(t, strings.ToLower(defs[0].Description), "javascript")
	assert.Contains(t, strings.ToLower(defs[1].Description), "declarative")

	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))
	verifiedFull := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:         run.Id,
			ThreadID:      thread.Id,
			EnvironmentID: env.Id,
			OwnerUserID:   env.OwnerUserId,
			ChannelID:     thread.ChannelId,
			Scopes:        DefaultScopedRunTokenScopes,
		},
		Thread: thread,
		Run:    run,
	}
	verifiedReadOnly := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:       run.Id,
			ThreadID:    thread.Id,
			OwnerUserID: env.OwnerUserId,
			ChannelID:   thread.ChannelId,
			Scopes:      []string{ScopeMCPRead},
		},
		Thread: thread,
		Run:    run,
	}

	// Unknown tool is not handled
	resp, handled := srv.HandleHTMLRenderToolCall(rctx, verifiedFull, "other_tool", json.RawMessage(`1`), json.RawMessage(`{}`))
	assert.False(t, handled)
	assert.Nil(t, resp)

	// html_preview succeeds with read-only scope and returns diagnostics without storing
	previewArgs, _ := json.Marshal(map[string]any{
		"html":  `<style>.kpi{color:var(--bm-accent)}</style><div class="kpi">ARR: $12M</div>`,
		"title": "ARR Snapshot",
	})
	resp, handled = srv.HandleHTMLRenderToolCall(rctx, verifiedReadOnly, "html_preview", json.RawMessage(`2`), previewArgs)
	require.True(t, handled)
	require.Nil(t, resp.Error)
	toolRes, ok := resp.Result.(mcpToolCallResult)
	require.True(t, ok)
	assert.False(t, toolRes.IsError)
	var diag HTMLValidationResult
	require.NoError(t, json.Unmarshal([]byte(toolRes.Content[0].Text), &diag))
	assert.True(t, diag.Valid)
	assert.Equal(t, "ARR Snapshot", diag.Title)
	assert.Equal(t, 0, srv.HTMLArtifacts().Len(), "html_preview must not persist artifacts")

	// html_preview cleanly flags disallowed <script> and external links
	badPreviewArgs, _ := json.Marshal(map[string]any{
		"html":  `<script>alert(1)</script><a href="https://evil.test">Exfil</a>`,
		"title": "Unsafe Preview",
	})
	resp, handled = srv.HandleHTMLRenderToolCall(rctx, verifiedReadOnly, "html_preview", json.RawMessage(`22`), badPreviewArgs)
	require.True(t, handled)
	toolRes = resp.Result.(mcpToolCallResult)
	assert.False(t, toolRes.IsError)
	var badDiag HTMLValidationResult
	require.NoError(t, json.Unmarshal([]byte(toolRes.Content[0].Text), &badDiag))
	assert.False(t, badDiag.Valid)
	assert.True(t, badDiag.HasScript)
	assert.NotEmpty(t, badDiag.Errors)
	assert.Contains(t, badDiag.ExternalResources, "https://evil.test")

	// html_render requires ScopeMCPWrite
	renderArgs, _ := json.Marshal(map[string]any{
		"html":   `<section><h1>Weekly Funnel</h1><p>Conversion +18%</p></section>`,
		"title":  "Weekly Funnel",
		"width":  720,
		"height": 520,
	})
	resp, handled = srv.HandleHTMLRenderToolCall(rctx, verifiedReadOnly, "html_render", json.RawMessage(`3`), renderArgs)
	require.True(t, handled)
	toolRes = resp.Result.(mcpToolCallResult)
	assert.True(t, toolRes.IsError)
	assert.Contains(t, toolRes.Content[0].Text, "mcp:write")

	// html_render with full scope persists artifact to authoritative store.AgentHarnessStore
	resp, handled = srv.HandleHTMLRenderToolCall(rctx, verifiedFull, "html_render", json.RawMessage(`4`), renderArgs)
	require.True(t, handled)
	require.Nil(t, resp.Error)
	toolRes = resp.Result.(mcpToolCallResult)
	assert.False(t, toolRes.IsError)

	var renderOut struct {
		ArtifactID     string `json:"artifact_id"`
		Title          string `json:"title"`
		RenderURL      string `json:"render_url"`
		MarkdownMarker string `json:"markdown_marker"`
		ByteSize       int    `json:"byte_size"`
		Width          int    `json:"width"`
		Height         int    `json:"height"`
	}
	require.NoError(t, json.Unmarshal([]byte(toolRes.Content[0].Text), &renderOut))
	assert.NotEmpty(t, renderOut.ArtifactID)
	assert.Equal(t, "Weekly Funnel", renderOut.Title)
	assert.Equal(t, "/api/v4/harness/artifacts/"+renderOut.ArtifactID, renderOut.RenderURL)
	assert.Contains(t, renderOut.MarkdownMarker, "```bettermost-html-artifact\n")
	assert.Contains(t, renderOut.MarkdownMarker, `"artifact_id":"`+renderOut.ArtifactID+`"`)
	assert.Contains(t, renderOut.MarkdownMarker, `"height":520`)
	assert.Equal(t, 720, renderOut.Width)
	assert.Equal(t, 520, renderOut.Height)

	// Persisted artifact is stored in store.AgentHarnessStore with full metadata
	persisted, err := st.GetHTMLArtifact(rctx, renderOut.ArtifactID)
	require.NoError(t, err)
	assert.Equal(t, env.OwnerUserId, persisted.OwnerUserId)
	assert.Equal(t, thread.ChannelId, persisted.ChannelId)
	assert.Equal(t, thread.Id, persisted.ThreadId)
	assert.Equal(t, run.Id, persisted.RunId)
	assert.Equal(t, "Weekly Funnel", persisted.Title)

	// html_render rejects forbidden HTML (<script>, meta refresh, external links)
	badArgs, _ := json.Marshal(map[string]any{
		"html":  `<meta http-equiv="refresh" content="0;url=https://evil.test">`,
		"title": "Bad",
	})
	resp, handled = srv.HandleHTMLRenderToolCall(rctx, verifiedFull, "html_render", json.RawMessage(`5`), badArgs)
	require.True(t, handled)
	toolRes = resp.Result.(mcpToolCallResult)
	assert.True(t, toolRes.IsError)
	assert.Contains(t, toolRes.Content[0].Text, "invalid HTML deliverable")
}

// TestHTMLArtifactMultiNodeAndRestartPersistence verifies P1 Finding 3:
// artifacts written on one HA node (MCPServer A) are readable from a completely separate
// HA node / post-restart reader (MCPServer B with empty local memory) via store.AgentHarnessStore,
// and channel-removal access control is enforced consistently across nodes.
func TestHTMLArtifactMultiNodeAndRestartPersistence(t *testing.T) {
	srvNodeA, sharedStore, host, signer, env, thread, run, _ := setupMCPTest(t)
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	verified := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:         run.Id,
			ThreadID:      thread.Id,
			EnvironmentID: env.Id,
			OwnerUserID:   env.OwnerUserId,
			ChannelID:     thread.ChannelId,
			Scopes:        DefaultScopedRunTokenScopes,
		},
		Thread: thread,
		Run:    run,
	}

	renderArgs, _ := json.Marshal(map[string]any{
		"html":   `<section><h2>Q4 Pipeline</h2><svg viewBox="0 0 100 40"><rect width="80" height="20" fill="var(--bm-chart-1)"/></svg></section>`,
		"title":  "Q4 Pipeline",
		"height": 600,
	})
	resp, handled := srvNodeA.HandleHTMLRenderToolCall(rctx, verified, "html_render", json.RawMessage(`10`), renderArgs)
	require.True(t, handled)
	require.Nil(t, resp.Error)
	toolRes := resp.Result.(mcpToolCallResult)
	require.False(t, toolRes.IsError, toolRes.Content[0].Text)

	var out struct {
		ArtifactID string `json:"artifact_id"`
	}
	require.NoError(t, json.Unmarshal([]byte(toolRes.Content[0].Text), &out))
	require.NotEmpty(t, out.ArtifactID)

	// Simulate Node B (or fresh process after server restart) sharing only the persistent store.
	srvNodeB := NewMCPServer(MCPServerConfig{
		Store:  sharedStore,
		Signer: signer,
		Host:   host,
		Logger: mlog.CreateConsoleTestLogger(t),
	})
	assert.Equal(t, 0, srvNodeB.HTMLArtifacts().Len(), "Node B must have an empty in-memory cache")

	// Node B serves the artifact to a user with current channel read permission
	got, err := srvNodeB.GetHTMLArtifactForUser(rctx, out.ArtifactID, env.OwnerUserId, func(chID string) bool {
		return chID == thread.ChannelId
	})
	require.NoError(t, err)
	assert.Equal(t, out.ArtifactID, got.ID)
	assert.Equal(t, "Q4 Pipeline", got.Title)
	assert.Equal(t, 600, got.Height)

	// Node B denies the creator if removed from the channel
	_, err = srvNodeB.GetHTMLArtifactForUser(rctx, out.ArtifactID, env.OwnerUserId, func(string) bool {
		return false
	})
	require.ErrorIs(t, err, ErrHTMLArtifactForbidden)

	// Direct store reader (as used by api4 with nil fallback) also serves the persisted artifact
	gotDirect, err := GetHTMLArtifactForUser(rctx, sharedStore, nil, out.ArtifactID, "teammate_user", func(chID string) bool {
		return chID == thread.ChannelId
	})
	require.NoError(t, err)
	assert.Equal(t, out.ArtifactID, gotDirect.ID)

	// Isolated unit test fallback works when Store == nil
	srvMemoryOnly := NewMCPServer(MCPServerConfig{Logger: mlog.CreateConsoleTestLogger(t)})
	savedMem, err := srvMemoryOnly.SaveHTMLArtifact(rctx, &HTMLArtifact{
		OwnerUserID: "u_mem",
		Title:       "Mem Only",
		HTML:        "<p>Memory fallback</p>",
	})
	require.NoError(t, err)
	gotMem, err := srvMemoryOnly.GetHTMLArtifactForUser(rctx, savedMem.ID, "u_mem", nil)
	require.NoError(t, err)
	assert.Equal(t, savedMem.ID, gotMem.ID)
}

// Verify model.NewId() produces URL-safe artifact IDs compatible with api4 route regex.
func TestHTMLArtifactGeneratedIDFormat(t *testing.T) {
	st := NewHTMLArtifactStore(HTMLArtifactStoreConfig{})
	a, err := st.Put(&HTMLArtifact{HTML: "<p>ok</p>"})
	require.NoError(t, err)
	assert.Len(t, a.ID, len(model.NewId()))
	for _, r := range a.ID {
		assert.True(t, (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || (r >= 'A' && r <= 'Z') || r == '_' || r == '-')
	}
}
