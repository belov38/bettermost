# Runner process-level e2e suite — design

## Intent

Catch breakage at the seams of `harness-runner` — real driver → real session manager → real WS
transport → server — that unit tests cannot see. Motivation: a batch of T3 Code ports (#159–#167)
touched recovery paths (session_lost, broken sessions, slow CLI exit) that are only tested per
module today. Success = confidence that failure → recovery works end to end, in CI, on every
runner change.

## Goals

- Run the built `dist/index.js` as a child process against an in-test WS server standing in for
  Bettermost.
- Replace provider CLIs with fake scripts selected by env vars, scripted per scenario.
- Assert on the runner's event stream (run.started / run.failed / run.completed, error codes,
  `session_lost`, ordering, no loss/duplication) and on recovery on the next turn.

## Non-goals

- No Docker, no real Bettermost server, no real provider CLIs (that is "option 2", later).
- No new product behavior. If a scenario exposes a bug, it is fixed in its own PR.

## Anti-goals

- Flaky tests. Every wait is event-driven with a bounded timeout; no fixed sleeps as assertions.
- Slow tests: whole suite budget ~30 s inside `npm test`. If exceeded, move to a separate CI step.

## Constraints

- Lives in `harness-runner/test/e2e/` with its own `vitest.e2e.config.ts`, excluded from the
  default config. `npm test` runs the unit tests, then `npm run test:e2e`, so the e2e processes
  never compete with tightly timed unit tests. CI is unchanged (`make build-harness-runner`
  precedes `npm test`, so `dist/` exists).
- The suite runs `dist/index.js`, so `npm run build` must precede it.
- Reuse the existing provider fakes; Claude needs a new fake CLI because the unit tests stub the
  SDK in process rather than the CLI it spawns.

## Approaches

1. **Process-level (chosen):** real runner process + test WS server + fake CLIs. Covers signals,
   restarts, child processes, real transport.
2. In-process: import `main()` with injected config. Faster, but cannot test SIGKILL/restart or
   real child-process lifecycles — exactly what breaks.
3. Docker stack with chaos. Most realistic, too slow/heavy for per-PR CI now.

## Design

- The test server plays Bettermost: it acks events itself, so a reconnect replays only what it has
  not acked, and it records every frame per connection so tests can prove nothing was lost or
  duplicated across a drop.
- A restart reuses the runner's state dir, the way a pod restart keeps its volume.
- The runner passes only allowlisted environment variables to provider CLIs, so scenario knobs
  for the fakes live in the wrapper scripts that launch them, never in the runner's environment.
- Scenarios are chosen per turn (a prompt tag for Codex) or per fake (env in its wrapper).

## Scenarios (first wave)

1. Codex crashes mid-turn → `run.failed`; the next turn succeeds.
2. Codex rejects audio input → `run.failed` with `session_lost`; next turn starts a fresh session.
3. Claude slow exit → the next turn on the same session waits for the previous CLI to exit.
4. Antigravity INVALID_MEDIA → session marked broken; next turn reports `session_lost: true`.
5. WS drop mid-turn → after reconnect every event arrives in order, no gaps, no duplicates.
6. Runner SIGKILL mid-turn → after restart the runner does not claim the lost run as active; a new
   turn resumes the thread.

## Left to the builder

Exact helper APIs, scenario encoding in fakes, per-test timeouts, and which assertions on
`runner.hello` after restart are stable enough to make.
