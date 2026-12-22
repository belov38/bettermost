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
- The suite runs `dist/index.js`, so `npm run build` must precede it (the earlier local failure of
  `test/entrypoint.test.ts` was a missing build, not a bug).
- Reuse existing fakes: `test/fixtures/mockCodexAppServer.mjs`, `mockOpenCode*Server.mjs`,
  `test/helpers/fakeAgy.mjs`, the Claude fake from `claudeDriver.test.ts` (extract to a fixture).

## Approaches

1. **Process-level (chosen):** real runner process + test WS server + fake CLIs. Covers signals,
   restarts, child processes, real transport.
2. In-process: import `main()` with injected config. Faster, but cannot test SIGKILL/restart or
   real child-process lifecycles — exactly what breaks.
3. Docker stack with chaos. Most realistic, too slow/heavy for per-PR CI now.

## Design

- `test/e2e/helpers/testServer.ts`: WS server that accepts `runner.hello`, acks events
  (tracking `last_acked_seq` per run), sends server frames (`server.start_turn`, …), exposes
  `waitFor(predicate, timeout)` over received events, and can drop the connection on command.
  Records every event so tests assert completeness and ordering across reconnects.
- `test/e2e/helpers/runnerProcess.ts`: spawns `dist/index.js` with a tmp workspace/state dir and
  fake-CLI env (`CODEX_BINARY_PATH`, `CLAUDE_BIN`, `ANTIGRAVITY_BIN`, …), supports SIGKILL and
  restart with the same state dir, captures stderr for failure diagnostics.
- Fake CLIs read a scenario env var (e.g. `BM_E2E_SCENARIO`) and/or a scenario file to decide when
  to crash, which error to return, or how slowly to exit.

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
