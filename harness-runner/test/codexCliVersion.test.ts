import { describe, expect, it } from "vitest";

import { parseCodexCliVersion } from "../src/drivers/codex/codexDriver.js";

describe("parseCodexCliVersion (adapted from T3 Code #40788)", () => {
  it("reads Codex CLI version output", () => {
    expect(parseCodexCliVersion("codex-cli 0.159.0\n")).toBe("0.159.0");
    expect(parseCodexCliVersion("codex-cli 0.160.0-alpha.1")).toBe("0.160.0-alpha.1");
    expect(parseCodexCliVersion("0.1.4161006\r\n")).toBe("0.1.4161006");
  });

  it("ignores other binaries at the Codex path", () => {
    expect(parseCodexCliVersion("opencode v1.2.3\n")).toBeUndefined();
    expect(parseCodexCliVersion("Some tool\nversion 1.2.3\n")).toBeUndefined();
    expect(parseCodexCliVersion("")).toBeUndefined();
  });
});
