import { describe, expect, it } from "vitest";

import { redactObject, redactSecrets } from "../src/core/redact.js";

describe("structured secret redaction", () => {
  it("redacts sensitive keys recursively before serialization", () => {
    const input = {
      url: "wss://chat.example.com/ws",
      authorization: "Bearer raw_header_value",
      headers: {
        Authorization: "raw-no-bearer-prefix",
        Cookie: "MMAUTHTOKEN=abc123",
      },
      nested: {
        apiKey: "plain-api-key-val",
        api_key: "snake-api-key",
        runnerToken: "my_tok_value",
        password: "hunter2",
        clientSecret: "topsecret",
        safeField: "keep-me",
      },
      list: [{ token: "list_tok" }, "Bearer inline_tok_999"],
    };

    const redacted = redactObject(input) as Record<string, unknown>;
    const serialized = JSON.stringify(redacted);

    expect(serialized).not.toContain("raw_header_value");
    expect(serialized).not.toContain("raw-no-bearer-prefix");
    expect(serialized).not.toContain("MMAUTHTOKEN=abc123");
    expect(serialized).not.toContain("plain-api-key-val");
    expect(serialized).not.toContain("snake-api-key");
    expect(serialized).not.toContain("my_tok_value");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("topsecret");
    expect(serialized).not.toContain("list_tok");
    expect(serialized).not.toContain("inline_tok_999");
    expect(serialized).toContain("keep-me");
  });

  it("scrubs explicitly registered known secret values from arbitrary strings and nested objects", () => {
    const known = ["opaque-runner-token-xyz123456"];
    expect(redactSecrets("failed auth with opaque-runner-token-xyz123456 on host", known)).toBe(
      "failed auth with [REDACTED] on host",
    );

    const obj = redactObject(
      { detail: "err: opaque-runner-token-xyz123456" },
      known,
    ) as { detail: string };
    expect(obj.detail).toBe("err: [REDACTED]");
  });
});
