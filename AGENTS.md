# AGENTS.md

Explicitly import subdirectory instruction files that must always be in context:
@server/AGENTS.md
@e2e-tests/playwright/AGENTS.md

## Development & Merge Workflow (Mandatory)

All changes to `main` **MUST** go through a Pull Request with a **green GitHub Actions CI**. No exceptions.

### Hard Rules
- **Never commit directly to `main`.** Always start work on a dedicated branch created from up-to-date `origin/main`.
- **Never merge locally into `main` (`git checkout main && git merge ...`) and never push directly to `origin/main`.**
- **Never merge a PR with red, pending, or missing CI checks.**
- **When the user says "мерж в main" / "merge to main" / "заливай"**, it ALWAYS means the full GitHub PR flow:
  1. Push the feature/fix/sync branch to `origin`.
  2. Open (or update) a Pull Request into `main`.
  3. Wait until GitHub Actions CI completes and is **100% green** (fix any failures on the same branch and re-run).
  4. Merge the PR on GitHub (not locally) with the method from [Merge method](#merge-method) and delete the remote branch.
  5. Sync local `main` via `git checkout main && git pull --ff-only`.
- **Never push to `origin` unless the user asks** (asking to open a PR or merge to `main` authorizes pushing the working branch, never `main`).
- **Never reuse an already-merged branch** — always create a fresh branch from `origin/main`.

### Standard Development Cycle
1. **Branch:** `git fetch origin && git checkout -b <type>/<short-slug> origin/main`
   - Branch prefixes: `feat/`, `fix/`, `security/`, `sync/`, `chore/`, `release/`.
2. **Implement:** Make focused, atomic commits (include `Upstream:` / `Upstream-Status:` trailers and `UPSTREAM.yaml` updates when porting upstream changes).
3. **Verify locally:** Run targeted build/typecheck/lint/unit tests for every touched component before pushing. Do not run repo-wide suites unless asked; CI owns them.
4. **Open PR:** Push the branch (`git push -u origin <branch>`) and open a PR against `main` following [Pull Requests](#pull-requests).
5. **Green CI Gate:** Wait for all triggered GitHub Actions checks in `.github/workflows/ci.yml` to pass. If anything fails, inspect logs, fix on the branch, push, and re-verify.
6. **Merge via PR:** Merge only through GitHub after CI is green, delete the merged branch, and fast-forward local `main`.
7. **Releases:** Release builds and tags are cut only from a green `main`. See [Releases](#releases).

### Merge method

- **Squash and merge** is the default for our own work (`feat/`, `fix/`, `security/`, `chore/`, `release/`). The PR title becomes the commit subject on `main` with `(#N)` appended, so `main` reads as one line per PR. Review-round commits ("address CodeRabbit round 2") and `Merge origin/main into …` commits disappear. Keep `Co-Authored-By:` trailers in the branch commits: the repo's squash message is the list of branch commit messages, so the trailers survive the squash.
- **Create a merge commit** only for PRs that port upstream or community-fork commits (`sync/` branches, or any PR whose commits carry `Upstream:` trailers). Squashing would collapse the original authors into one commit authored by us. See [Upstream Tracking](#upstream-tracking-upstreamyaml).
- With `gh`: `gh pr merge <N> --squash --delete-branch` or `gh pr merge <N> --merge --delete-branch`.
- To bring `main` into a long-lived branch, `git merge origin/main` on the branch is fine; squash removes it from `main`'s history.

## Pull Requests

- **One problem per PR.** Include every change that fix needs (server, webapp, mobile, migrations, tests, docs). Cleanup, refactors and a second fix go in their own PRs. Split a large feature into a stack of PRs that each leave `main` working.
- **Title:** conventional commit in plain language that describes the behavior, not the code: `fix(webapp): threads no longer jump to the top after a reply`, `feat(agents): run Antigravity sessions from mobile`. After squash the title is the commit subject and the changelog line, so it must stand on its own.

When creating a pull request, follow `.github/PULL_REQUEST_TEMPLATE.md` exactly:

- Remove all `<!-- -->` comments.
- Omit sections that are not applicable (Ticket Link, Screenshots) — do not write N/A, just remove the header.
- `#### Verification` is required: how you reproduced the problem, what you ran or clicked to check the fix, and what you saw. "Tests pass" alone is not evidence. Ephemeral repro output counts; `Tests kept: none` is fine when the fix does not need a permanent test. Say what you could not check.
- UI changes need before/after screenshots; motion or timing needs a short recording. Upload them to the PR, never commit PR-only assets.
- The `#### Release Note` header and its "```release-note" fenced code block **must always be present** (WITHOUT escaping the ``` characters). Write `NONE` if the change has no API, schema, UI, or breaking changes. `release/notes.py` copies these blocks into the release notes, so write them for an admin reading the release.
- **End the body with the model and harness that did the work**, on its own line: `Built with Claude Opus 5.5 in T3 Code.` When different models wrote and reviewed it: `Author: <model> (<harness>). Reviewer: <model>.` Use the exact model name you are running as. Omit the line only when a human wrote the change without an agent.

## Hit every surface

The most common defect is a change that works on the path you tested and is missing everywhere else. Before calling work done, walk this list and say in the PR which entries applied:

- **Clients.** Webapp, mobile (`mobile/`), desktop (`desktop/`, which embeds the webapp but has its own main process, deep links and notifications). A server feature with no client path, or a webapp-only fix for a bug mobile also has, is half done.
- **API and contracts.** REST (`api/` OpenAPI spec), websocket events, `server/public/model`, and the redux client in `webapp/channels/src/packages/mattermost-redux`. Mobile pins its own client code; check it follows.
- **Schema.** Migrations in both directions, and behavior on a database that already has data.
- **Cluster / HA.** Multiple server nodes: cluster messages, caches that must be invalidated across nodes, jobs that must run once, leaderless mode.
- **Agents and runner.** `harness-runner` drivers, each provider adapter (decide "not supported" explicitly), and both Docker and Kubernetes runtimes.
- **Permissions.** System admin, team admin, member, guest, bot; System Console settings and their defaults.
- **Reverse states.** Every way in needs a way out (archive/unarchive, enable/disable, connect/disconnect). A one-way door is a bug.
- **Languages.** User-facing strings go through i18n (`webapp/channels/src/i18n/en.json`, `mobile/assets/base/i18n/en.json`, `server/i18n/en.json`).
- **Branding.** No new user-visible "Mattermost" strings, URLs or bundle IDs; see `branding.config.json`.
- **Docs.** Check whether the change makes existing guidance wrong. Follow [Documentation](#documentation).

## Documentation

Most code changes need no documentation change. Agents and maintainers can read the code.

- `docs/` is for decisions and their reasons, constraints that span components, and traps that are hard to see from the source. Before adding a paragraph, ask what a maintainer would get wrong without it.
- Do not enumerate fields, constants or timeouts, narrate control flow, keep file catalogs, or append PR summaries. Anything that can drift will drift.
- A local reason the code cannot show goes in a short nearby comment.
- When a documented decision changes, rewrite or remove the old text instead of appending a new account.
- **Do not commit implementation plans, research notes or agent scratch files.** Keep them outside the repo. Track work in the GitHub issue; the merged PR is the implementation record.

## Releases

Two channels, both built from `main`:

- **nightly** — `.github/workflows/nightly.yml` runs daily (and on demand, from `main` only). When `main` moved since the last nightly it tags `vX.Y.Z-nightly.YYYYMMDD.<run>` (X.Y.Z = next patch after the last stable tag), builds every artifact a stable release has (`.github/workflows/build-release-artifacts.yml`: server, Calls, push-proxy, signed macOS/Windows desktop, Linux desktop, signed Android APK), pushes `ghcr.io/<owner>/bettermost:<tag>` and `:nightly`, then publishes a GitHub prerelease with `SHA256SUMS` and notes. Nightlies are not uploaded to RuStore. It keeps the 10 newest nightlies.
- **stable** — **promotes the commit of a nightly that has been run**, never `main` HEAD: `make tag-stable VERSION=vX.Y.Z FROM=<the nightly tag you tested>` tags that nightly's commit (without `FROM`, the newest published nightly), and pushing that tag starts `.github/workflows/release.yml` (for a tag on a commit older than that workflow, run it from `main`: `gh workflow run release.yml --ref main -f tag=vX.Y.Z`), which builds, signs and publishes every artifact in GitHub Actions (macOS and Windows desktop and Android are signed; Linux desktop packages only have `SHA256SUMS`); `make release VERSION=vX.Y.Z` is the local fallback. Publishing a stable release starts `.github/workflows/rustore.yml`, which sends the APK to RuStore moderation and publishes it automatically once moderation passes (variable `RUSTORE_PUBLISH_TYPE=MANUAL` to publish by hand). iOS ships to TestFlight separately via `.github/workflows/ios-testflight.yml` and `release/ios.sh`.

Release notes come from `release/notes.py`: in CI Claude writes the summary from the PRs' titles, `release-note` blocks and summaries (`--ai`, secret `ANTHROPIC_API_KEY`; plain `release-note` blocks if that fails), then the full PR list. Details in `release/README.md`.

## Responding to review bots (CodeRabbit, Bugbot)

- Before fixing any finding, verify it against the code: read the callee, check
  whether the behavior is already handled, and confirm the PR's diff introduces
  or worsens it.
- Fix a Critical or Major finding once you have confirmed it is real. If it is
  wrong, or the diff neither introduces nor worsens it, reply with the reason
  instead. Don't dismiss a finding only because the underlying failure predates
  the PR: if the diff makes it worse, it counts.
- Fix a Minor finding only if it is a defect someone would hit: wrong behavior,
  a security or privacy gap, data loss, a crash or hang, a realistic race, a
  flaky or falsely passing test, a docs command that fails, a wrong fact, or a
  control unusable by keyboard or screen reader.
- For any other Minor finding (wording, typos, qualifying accurate text, extra
  assertions, defensive checks for inputs that won't occur, refactors), do not
  change code. Reply once: "Skipping: nit, no user impact."
- Batch all review fixes into one commit per review round.
- Never argue with the bot to create a learning; leave design disagreements for
  a human.
- If CodeRabbit says "Reviews paused", comment `@coderabbitai resume`. If findings
  are fixed but it still requests changes, reply `@coderabbitai resolve` on each
  fixed finding's thread, not as a top-level PR comment.
  Use `@coderabbitai review` only for new commits it has not reviewed.

| Situation | Command |
| --- | --- |
| A notice says "Reviews paused" | `@coderabbitai resume` |
| New commits, not paused, no review after 20 minutes | `@coderabbitai review` |
| Findings fixed, but CodeRabbit still requests changes | `@coderabbitai resolve` as a reply on each fixed finding's thread, not a top-level PR comment |

## Upstream Tracking (`UPSTREAM.yaml`)

Bettermost tracks upstream Mattermost sync watermarks, cherry-picked/adapted PRs,
and explicitly skipped PRs in `UPSTREAM.yaml`.

- Before auditing or porting an upstream PR, check `UPSTREAM.yaml` (and `git log --grep="Upstream:"`) to avoid duplicate work.
- Whenever you sync a component, cherry-pick/adapt an upstream PR, or explicitly reject one, update `UPSTREAM.yaml` in the same commit/PR.
- **Preserve original commit authors** when porting upstream or community-fork commits: use `git am` (with `.patch`) or `git commit --author="Name <email>" --date="<author_date>"` for 1-to-1 ports (and `Author` or `Co-authored-by:` for adapted ports), and merge those PRs via **Merge commit** (not Squash) so contributor attribution is preserved on GitHub; everything else is squashed (see [Merge method](#merge-method)).
- Include Git trailers in commits that port upstream or fork changes:
  - `Upstream: <owner>/<repo>#<number>` (or `<owner>/<repo>@<sha>`)
  - `Upstream-Status: cherry-picked | adapted | synced`
- Run `python3 tools/check-upstream.py` to see new commits after each watermark, status/HEAD changes on tracked open PRs, and recent security advisories.
- Run `python3 tools/check-forks.py` (with `FORKS.yaml`) to scan recently active community/downstream forks for fixes and features not yet submitted upstream.
