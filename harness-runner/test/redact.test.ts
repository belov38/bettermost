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

  it("redacts per-run scoped tokens with bmrt_ prefix and runner tokens with bmr_ prefix", () => {
    const scoped = "bmrt_eyJydW5faWQiOiJydW4xIn0.HMAC_sig-1234567890_XYZ";
    const runner = "bmr_0123456789abcdef0123456789abcdef";

    const out = redactSecrets(`failed using ${scoped} and ${runner}`);
    expect(out).not.toContain("bmrt_");
    expect(out).not.toContain("eyJydW5faWQiOiJydW4xIn0");
    expect(out).not.toContain("HMAC_sig");
    expect(out).not.toContain("bmr_0123");
    expect(out).toBe("failed using [REDACTED] and [REDACTED]");
  });

  it("redacts Google API keys, Google OAuth ya29 tokens, and GEMINI_API_KEY / GOOGLE_API_KEY assignments", () => {
    const apiKey = "AIzaSyD1234567890abcdefghijklmnop_XYZ";
    const oauth = "ya29.a0AfH6SMC_token_value-123.456";
    const out = redactSecrets(
      `failed ${apiKey} and ${oauth} with GEMINI_API_KEY=my_gem_secret GOOGLE_API_KEY=my_goog_secret`,
    );
    expect(out).not.toContain(apiKey);
    expect(out).not.toContain(oauth);
    expect(out).not.toContain("my_gem_secret");
    expect(out).not.toContain("my_goog_secret");
    expect(out).toBe(
      "failed [REDACTED] and [REDACTED] with GEMINI_API_KEY=[REDACTED] GOOGLE_API_KEY=[REDACTED]",
    );
  });

  it("redacts OAuth callback code query params, Google OAuth codes (4/0...), and refresh tokens (1//...)", () => {
    const authCode = "4/0Ab-x_y.z~secretCode123";
    const refreshTok = "1//0gRefreshToken_abc-123.xyz";
    const callbackUrl = `https://antigravity.google/oauth-callback?state=S&code=${authCode}&scope=openid`;
    const out = redactSecrets(`url=${callbackUrl} bare=${authCode} refresh=${refreshTok}`);

    expect(out).not.toContain(authCode);
    expect(out).not.toContain(refreshTok);
    expect(out).toContain("code=[REDACTED]&scope=openid");
    expect(out).toContain("bare=[REDACTED]");
    expect(out).toContain("refresh=[REDACTED]");
  });
});
