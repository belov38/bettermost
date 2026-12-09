<!--
Title: conventional commit in plain language that says what changes for the user,
e.g. "fix(webapp): threads no longer jump to the top after a reply". The title becomes
the squash commit on main and the changelog line, so it must stand on its own.
One problem per PR. Summary, Verification and Release Note are required; drop
Ticket Link and Screenshots when they do not apply.
-->

#### Summary
<!-- The problem in a sentence or two (expected vs actual behavior), then how this
PR fixes it. If it spans components, say why each one is needed for the same fix. -->

#### Verification
<!-- How you reproduced the problem, what you ran or clicked to check the fix, and
what you saw. "Tests pass" alone is not evidence. Ephemeral repro output is fine;
"Tests kept: none" is fine when the fix does not need a permanent test. Say what
you could not check. -->

#### Ticket Link
<!--
Fixes: https://github.com/belov38/bettermost/issues/XXX
Upstream: mattermost/mattermost#XXX
-->

#### Screenshots
<!-- Before/after for UI changes; a short recording when motion or timing matters.
Upload to the PR, never commit PR-only assets. -->

#### Release Note
<!--
Write a release note if this PR includes any of:
* API or config changes.
* Schema migrations (added/dropped tables or columns, index changes, column type changes).
* User-visible behavior changes (UI, CLI, websocket).
* Deprecations, breaking changes, or compatibility notes.

The release-note block must always be present. Use past tense. Write NONE if none of the above apply.
release/notes.py copies these blocks into the GitHub release notes.

Example:
```release-note
Added new API endpoints POST /api/v4/foo and GET /api/v4/foo/:foo_id.
```

```release-note
NONE
```
-->
```release-note

```

<!-- If an agent did the work, end with the model and harness, e.g.
"Built with Claude Opus 5.5 in T3 Code." or "Author: <model> (<harness>). Reviewer: <model>." -->
