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
  4. Merge the PR on GitHub (not locally) and delete the remote branch.
  5. Sync local `main` via `git checkout main && git pull --ff-only`.
- **Never push to `origin` unless the user asks** (asking to open a PR or merge to `main` authorizes pushing the working branch, never `main`).
- **Never reuse an already-merged branch** — always create a fresh branch from `origin/main`.

### Standard Development Cycle
1. **Branch:** `git fetch origin && git checkout -b <type>/<short-slug> origin/main`
   - Branch prefixes: `feat/`, `fix/`, `security/`, `sync/`, `chore/`, `release/`.
2. **Implement:** Make focused, atomic commits (include `Upstream:` / `Upstream-Status:` trailers and `UPSTREAM.yaml` updates when porting upstream changes).
3. **Verify locally:** Run targeted build/typecheck/lint/unit tests for every touched component before pushing.
4. **Open PR:** Push the branch (`git push -u origin <branch>`) and open a PR against `main` summarizing changes, local checks, and upstream references.
5. **Green CI Gate:** Wait for all triggered GitHub Actions checks in `.github/workflows/ci.yml` to pass. If anything fails, inspect logs, fix on the branch, push, and re-verify.
6. **Merge via PR:** Merge only through GitHub after CI is green, delete the merged branch, and fast-forward local `main`.
7. **Releases:** Release builds and tags are cut only from a green `main`.

## Pull Requests

When creating a pull request, follow `.github/PULL_REQUEST_TEMPLATE.md` exactly:

- Remove all `<!-- -->` comments.
- Omit sections that are not applicable (Ticket Link, Screenshots) — do not write N/A, just remove the header.
- The `#### Release Note` header and its "```release-note" fenced code block **must always be present** (WITHOUT escaping the ``` characters). Write `NONE` if the change has no API, schema, UI, or breaking changes.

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

## Cursor Cloud Agents

Cursor Cloud Agents must follow `.cursor/AGENTS.md`, materialized by `.cursor/scripts/cloud-agent-start.sh`.

## Access control (ABAC)

Permission checks live in server/channels/app/authorization.go, and the
handlers in server/channels/api4/ enforce them. Access control code also
lives in server/channels/app/access_control*.go, server/einterfaces/,
server/public/model/access_*.go and
webapp/platform/types/src/render_permissions.ts, and in any code that asks
for an access decision through AccessEvaluation.

Before you change any of it, read the ABAC rules in the enterprise repo,
checked out next to this one: ../enterprise/abac/rules/. Each rule's
header lists the paths it covers. Follow every rule that covers your
change. No exceptions, however small the change.

## Upstream Tracking (`UPSTREAM.yaml`)

Bettermost tracks upstream Mattermost sync watermarks, cherry-picked/adapted PRs,
and explicitly skipped PRs in `UPSTREAM.yaml`.

- Before auditing or porting an upstream PR, check `UPSTREAM.yaml` (and `git log --grep="Upstream:"`) to avoid duplicate work.
- Whenever you sync a component, cherry-pick/adapt an upstream PR, or explicitly reject one, update `UPSTREAM.yaml` in the same commit/PR.
- **Preserve original commit authors** when porting upstream or community-fork commits: use `git am` (with `.patch`) or `git commit --author="Name <email>" --date="<author_date>"` for 1-to-1 ports (and `Author` or `Co-authored-by:` for adapted ports), and merge PRs via **Merge commit** (not Squash) so contributor attribution is preserved on GitHub.
- Include Git trailers in commits that port upstream or fork changes:
  - `Upstream: <owner>/<repo>#<number>` (or `<owner>/<repo>@<sha>`)
  - `Upstream-Status: cherry-picked | adapted | synced`
- Run `python3 tools/check-upstream.py` to see new commits after each watermark, status/HEAD changes on tracked open PRs, and recent security advisories.
- Run `python3 tools/check-forks.py` (with `FORKS.yaml`) to scan recently active community/downstream forks for fixes and features not yet submitted upstream.
