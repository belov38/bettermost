import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  classifyAntigravityErrorText,
  parseGoDurationMs,
  watchAntigravityTurnOutcome,
} from "../src/drivers/antigravity/turnOutcome.js";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

const errorPayload = (error: string): Buffer =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);

const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);

const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
  ),
]);

const jsonQuotaError = (metadata: Record<string, string>, compact = false): Buffer => {
  const response = {
    error: {
      code: 429,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata,
          reason: "QUOTA_EXHAUSTED",
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${body}\n`,
  );
};

const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);

const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);

const NETWORK_BANNER_EOF_ERROR = Buffer.from(
  'There was a network issue connecting to the server, please try again.\u0012agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
);

const STREAM_UNEXPECTED_EOF_ERROR = Buffer.from(
  "API error (attempt 1): stream reading error: unexpected EOF2'778b0295-6b4e-4b03-b65f-932f3d10dc43-72",
);

const STREAM_IDLE_TIMEOUT_ERROR = Buffer.from(
  "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded2(5a73b415-4a99-488e-8134-6f9bbc556d6f-213",
);

const verificationError = (url: string | undefined, compact = false): Buffer => {
  const response = {
    error: {
      code: 403,
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: url },
          reason: "VALIDATION_REQUIRED",
        },
      ],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
  );
};

describe("antigravity turnOutcome (SQLite trajectory diagnostics)", () => {
  let profileDir: string;
  let conversationsDir: string;
  const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
  const fixedNow = new Date("2026-11-09T00:00:00.000Z");

  beforeEach(async () => {
    profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-agy-outcome-"));
    conversationsDir = path.join(profileDir, "antigravity-acp", "conversations");
    await fs.mkdir(conversationsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(profileDir, { recursive: true, force: true });
  });

  function createStepAppender(id = sessionId) {
    let nextIdx = 0;
    const dbPath = path.join(conversationsDir, `${id}.db`);
    return (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
        );
        const stmt = db.prepare("INSERT INTO steps VALUES (?, ?, ?)");
        for (const [type, payload] of steps) {
          stmt.run(nextIdx++, type, payload);
        }
      } finally {
        db.close();
      }
    };
  }

  it("parses Go durations including composite and sub-second units", () => {
    expect(parseGoDurationMs("4m42s")).toBe((4 * 60 + 42) * 1_000);
    expect(parseGoDurationMs("1h30m")).toBe(90 * 60_000);
    expect(parseGoDurationMs("3600s")).toBe(3_600_000);
    expect(parseGoDurationMs("500ms")).toBe(500);
    expect(parseGoDurationMs("invalid")).toBeUndefined();
    expect(parseGoDurationMs("0s")).toBeUndefined();
  });

  it("extracts QUOTA_EXHAUSTED with timestamp, quotaResetDelay, retryDelay, and Resets in durations", async () => {
    const appendSteps = createStepAppender();
    const input = Buffer.from("Run task");
    const reply = Buffer.from("OK");

    // First successful prompt creates the DB.
    const w1 = await watchAntigravityTurnOutcome(profileDir, sessionId);
    appendSteps([
      [USER_INPUT, input],
      [PLANNER_RESPONSE, reply],
    ]);
    expect(await w1.inspect("end_turn", { now: fixedNow })).toBeUndefined();

    // Go map QUOTA_EXHAUSTED: unparseable timestamp falls back to quotaResetDelay over retryDelay.
    const w2 = await watchAntigravityTurnOutcome(profileDir, sessionId);
    appendSteps([
      [USER_INPUT, input],
      [ERROR_MESSAGE, QUOTA_ERROR],
    ]);
    const quotaGo = await w2.inspect("end_turn", { now: fixedNow });
    expect(quotaGo).toMatchObject({
      errorCode: "antigravity_quota_exhausted",
      providerCode: "RESOURCE_EXHAUSTED",
      errorClass: "usage_limit",
      retryable: true,
      resetDelay: "3600s",
      resetAt: "2026-11-09T01:00:00.000Z",
      threadDisposition: "reusable",
    });
    expect(quotaGo?.message).toContain("Resets in 3600s");

    // Compact & pretty JSON bodies with quotaResetTimeStamp.
    for (const compact of [false, true]) {
      const wJson = await watchAntigravityTurnOutcome(profileDir, sessionId);
      appendSteps([
        [USER_INPUT, input],
        [
          ERROR_MESSAGE,
          jsonQuotaError(
            { quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" },
            compact,
          ),
        ],
      ]);
      const res = await wJson.inspect("end_turn", { now: fixedNow });
      expect(res).toMatchObject({
        errorCode: "antigravity_quota_exhausted",
        errorClass: "usage_limit",
        retryable: true,
        resetAt: "2026-11-09T01:05:00.000Z",
      });
      expect(res?.message).toContain("2026-11-09T01:05:00.000Z");

      // JSON body without timestamp uses quotaResetDelay over retryDelay.
      const wDelay = await watchAntigravityTurnOutcome(profileDir, sessionId);
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" }, compact)],
      ]);
      expect((await wDelay.inspect("end_turn", { now: fixedNow }))?.resetAt).toBe(
        "2026-11-09T01:00:00.000Z",
      );

      // JSON body with only retryDelay falls back to retryDelay.
      const wRetry = await watchAntigravityTurnOutcome(profileDir, sessionId);
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, jsonQuotaError({}, compact)],
      ]);
      expect((await wRetry.inspect("end_turn", { now: fixedNow }))?.resetAt).toBe(
        "2026-11-09T00:00:42.000Z",
      );
    }

    // Status message with "Resets in 4m42s."
    const wStatus = await watchAntigravityTurnOutcome(profileDir, sessionId);
    appendSteps([
      [USER_INPUT, input],
      [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
    ]);
    const statusRes = await wStatus.inspect("end_turn", { now: fixedNow });
    expect(statusRes).toMatchObject({
      errorCode: "antigravity_quota_exhausted",
      errorClass: "usage_limit",
      retryable: true,
      resetDelay: "4m42s",
      resetAt: "2026-11-09T00:04:42.000Z",
    });

    // Later turn quoting a quota notice in PLANNER_RESPONSE is NOT treated as an error.
    const wClean = await watchAntigravityTurnOutcome(profileDir, sessionId);
    appendSteps([
      [USER_INPUT, input],
      [PLANNER_RESPONSE, Buffer.from("You have reached your quota. Resets in 1 hour.")],
    ]);
    expect(await wClean.inspect("end_turn", { now: fixedNow })).toBeUndefined();

    // Refusal stopReason fails as QUOTA_EXHAUSTED even without new DB steps.
    const wRefusal = await watchAntigravityTurnOutcome(profileDir, sessionId);
    expect(await wRefusal.inspect("refusal", { now: fixedNow })).toMatchObject({
      errorCode: "antigravity_quota_exhausted",
      providerCode: "QUOTA_EXHAUSTED",
      errorClass: "usage_limit",
      retryable: true,
    });
  });

  it("classifies mid-turn transport drops (stream idle timeout, unexpected EOF, network banner) as retryable transport errors", async () => {
    const appendSteps = createStepAppender();
    const input = Buffer.from("Run");
    const reply = Buffer.from("Working...");

    // Stream idle timeout after model answered -> retryable + resumeWith: continue.
    const wIdle = await watchAntigravityTurnOutcome(profileDir, sessionId);
    appendSteps([
      [USER_INPUT, input],
      [PLANNER_RESPONSE, reply],
      [ERROR_MESSAGE, STREAM_IDLE_TIMEOUT_ERROR],
    ]);
    expect(await wIdle.inspect("end_turn", { now: fixedNow })).toEqual({
      errorCode: "antigravity_stream_idle_timeout",
      providerCode: "STREAM_IDLE_TIMEOUT",
      errorClass: "transport_error",
      message: "Antigravity timed out waiting for a response from the server. Retry this turn.",
      retryable: true,
      threadDisposition: "reusable",
      resumeWith: "continue",
    });

    // Unexpected EOF and network issue banner after model answered.
    for (const payload of [NETWORK_BANNER_EOF_ERROR, STREAM_UNEXPECTED_EOF_ERROR]) {
      const wNet = await watchAntigravityTurnOutcome(profileDir, sessionId);
      appendSteps([
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
        [TOOL, reply],
        [ERROR_MESSAGE, payload],
      ]);
      expect(await wNet.inspect("end_turn", { now: fixedNow })).toEqual({
        errorCode: "antigravity_transport_error",
        providerCode: "NETWORK_ERROR",
        errorClass: "transport_error",
        message: "There was a network issue connecting to Antigravity. Retry this turn.",
        retryable: true,
        threadDisposition: "reusable",
        resumeWith: "continue",
      });
    }

    // Transport drop before model answered -> retryable, no resumeWith.
    const wBefore = await watchAntigravityTurnOutcome(profileDir, sessionId);
    appendSteps([
      [USER_INPUT, input],
      [ERROR_MESSAGE, STREAM_UNEXPECTED_EOF_ERROR],
    ]);
    const beforeRes = await wBefore.inspect("end_turn", { now: fixedNow });
    expect(beforeRes).toEqual({
      errorCode: "antigravity_transport_error",
      providerCode: "NETWORK_ERROR",
      errorClass: "transport_error",
      message: "There was a network issue connecting to Antigravity. Retry this turn.",
      retryable: true,
      threadDisposition: "reusable",
    });

    // Steered prompt inherits reachedModel from turnStart baseline.
    const turnStart = await watchAntigravityTurnOutcome(profileDir, sessionId);
    appendSteps([
      [USER_INPUT, input],
      [PLANNER_RESPONSE, reply],
    ]);
    const steerWatcher = await watchAntigravityTurnOutcome(profileDir, sessionId, turnStart);
    appendSteps([
      [USER_INPUT, Buffer.from("follow-up")],
      [ERROR_MESSAGE, STREAM_UNEXPECTED_EOF_ERROR],
    ]);
    expect((await steerWatcher.inspect("end_turn", { now: fixedNow }))?.resumeWith).toBe(
      "continue",
    );
  });

  it("marks invalid thinking.signature errors with broken threadDisposition", async () => {
    const appendSteps = createStepAppender();
    for (const payload of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR]) {
      const watcher = await watchAntigravityTurnOutcome(profileDir, sessionId);
      appendSteps([
        [USER_INPUT, Buffer.from("next")],
        [ERROR_MESSAGE, payload],
      ]);
      const outcome = await watcher.inspect("end_turn", { now: fixedNow });
      expect(outcome).toMatchObject({
        errorCode: "antigravity_invalid_thinking_signature",
        providerCode: "INVALID_THINKING_SIGNATURE",
        errorClass: "provider_error",
        retryable: true,
        threadDisposition: "broken",
      });
    }
  });

  it("marks saved invalid or oversized media as a broken session (T3 Code #62364, #57144)", () => {
    const json = JSON.stringify({
      error: {
        code: 400,
        message: "Media input rejected.",
        status: "INVALID_ARGUMENT",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "INVALID_MEDIA",
            domain: "cloudcode-pa.googleapis.com",
          },
        ],
      },
    });
    const broken: Array<[string, string]> = [
      [
        `Agent execution terminated due to error. INVALID_ARGUMENT (code 400): Request failed. HTTP 400 Bad Request\n\n${json}`,
        "INVALID_MEDIA",
      ],
      [
        "Error 400, Message: Media input rejected., Status: INVALID_ARGUMENT, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[error_number:2011] reason:INVALID_MEDIA]]",
        "INVALID_MEDIA",
      ],
      [
        "INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.",
        "INVALID_MEDIA",
      ],
      [
        "Error 400, Message: mediaresolve: request inline media budget exceeded, Status: INVALID_ARGUMENT",
        "INLINE_MEDIA_BUDGET_EXCEEDED",
      ],
    ];
    for (const [text, providerCode] of broken) {
      expect(classifyAntigravityErrorText(text, { fromErrorStep: true }), text).toMatchObject({
        providerCode,
        errorClass: "provider_error",
        retryable: true,
        threadDisposition: "broken",
      });
    }
    // Other 400s, including ones that only quote INVALID_MEDIA, stay reusable.
    for (const text of [
      "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      "Error 400, Message: Unknown field reason:INVALID_MEDIA, Status: INVALID_ARGUMENT, Details: []",
    ]) {
      expect(classifyAntigravityErrorText(text, { fromErrorStep: true }), text).toMatchObject({
        providerCode: "INVALID_ARGUMENT",
        threadDisposition: "reusable",
      });
    }
  });

  it("surfaces trusted Google verification URLs and drops untrusted or malformed ones", () => {
    const validUrl = "https://accounts.google.com/v3/signin/continue?plt=fixture";
    const ok = classifyAntigravityErrorText(verificationError(validUrl, false).toString("utf8"), {
      fromErrorStep: true,
    });
    expect(ok).toMatchObject({
      errorCode: "antigravity_validation_required",
      providerCode: "VALIDATION_REQUIRED",
      errorClass: "permission_error",
      retryable: false,
      verificationUrl: validUrl,
    });

    const badHost = classifyAntigravityErrorText(
      verificationError("https://accounts.google.com.evil.test/v3/signin", true).toString("utf8"),
      { fromErrorStep: true },
    );
    expect(badHost?.verificationUrl).toBeUndefined();
    expect(badHost?.errorCode).toBe("antigravity_validation_required");
  });

  it("is strictly best-effort when DB is absent, corrupt, symlinked, or has an unexpected schema", async () => {
    // Missing DB / missing directory.
    const missingWatcher = await watchAntigravityTurnOutcome(
      path.join(profileDir, "does-not-exist"),
      sessionId,
    );
    expect(await missingWatcher.inspect("end_turn")).toBeUndefined();
    // Typed refusal still works without DB.
    expect((await missingWatcher.inspect("refusal"))?.errorCode).toBe(
      "antigravity_quota_exhausted",
    );

    // Invalid session ID path traversal.
    const badIdWatcher = await watchAntigravityTurnOutcome(profileDir, "../evil");
    expect(await badIdWatcher.inspect("end_turn")).toBeUndefined();

    // Corrupt file at DB path.
    const corruptId = "corrupt-session-1";
    await fs.writeFile(path.join(conversationsDir, `${corruptId}.db`), "not a sqlite file");
    const corruptWatcher = await watchAntigravityTurnOutcome(profileDir, corruptId);
    expect(await corruptWatcher.inspect("end_turn")).toBeUndefined();

    // Different schema (no steps table / missing columns).
    const altSchemaId = "alt-schema-session-1";
    const altDb = new sqlite.DatabaseSync(path.join(conversationsDir, `${altSchemaId}.db`));
    try {
      altDb.exec("CREATE TABLE other_table (id INTEGER PRIMARY KEY, body TEXT)");
    } finally {
      altDb.close();
    }
    const altWatcher = await watchAntigravityTurnOutcome(profileDir, altSchemaId);
    expect(await altWatcher.inspect("end_turn")).toBeUndefined();

    // Symlinked DB file must be ignored safely.
    const realTarget = path.join(profileDir, "outside.db");
    const targetDb = new sqlite.DatabaseSync(realTarget);
    try {
      targetDb.exec(
        "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
      );
      targetDb.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(0, ERROR_MESSAGE, QUOTA_ERROR);
    } finally {
      targetDb.close();
    }
    const symlinkId = "symlink-session-1";
    await fs.symlink(realTarget, path.join(conversationsDir, `${symlinkId}.db`));
    const symlinkWatcher = await watchAntigravityTurnOutcome(profileDir, symlinkId);
    expect(await symlinkWatcher.inspect("end_turn")).toBeUndefined();
  });

  it("reads errors whose status is the HTTP code (T3 Code #63210)", () => {
    // The protobuf length byte before the status can itself be an ASCII letter.
    for (const prefix of ["", "Agent execution terminated due to error. ", "K"]) {
      expect(
        classifyAntigravityErrorText(`${prefix}503 (code 503): Upstream is overloaded.`, {
          fromErrorStep: true,
        }),
        prefix,
      ).toMatchObject({ providerCode: "503", message: expect.stringContaining("Upstream is overloaded.") });
    }
  });
});
