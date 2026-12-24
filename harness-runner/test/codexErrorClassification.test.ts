import { describe, expect, it } from "vitest";

import {
  classifyCodexTerminalFailure,
  isCodexRejectedAudioInput,
} from "../src/drivers/codex/errorClassification.js";

describe("Codex rejected audio input (adapted from T3 Code #56645, #61823)", () => {
  it("detects audio Codex rejected and stored in its native thread", () => {
    expect(isCodexRejectedAudioInput("badRequest", "The audio input is too long. Max 1500s")).toBe(
      true,
    );
    expect(
      isCodexRejectedAudioInput(
        "other",
        "Invalid 'input[2].content[1].audio_url': string too long. Expected a string with maximum length 52428800",
      ),
    ).toBe(true);
    // #63426: Codex can list audio support for a model whose backend rejects it.
    expect(isCodexRejectedAudioInput("other", "Audio input is not supported by this model")).toBe(
      true,
    );
    expect(isCodexRejectedAudioInput("other", "The audio input is too long")).toBe(false);
    expect(isCodexRejectedAudioInput("badRequest", "Invalid model")).toBe(false);
  });

  it("reports the native session as lost so the server resumes the thread via handoff", () => {
    const classified = classifyCodexTerminalFailure({
      nativeCode: "badRequest",
      errorInfo: "badRequest",
      message: "The audio input is too long",
    });
    expect(classified.errorCode).toBe("session_lost");
    expect(classified.errorClass).toBe("provider_error");
    expect(classified.nativeCode).toBe("badRequest");

    expect(
      classifyCodexTerminalFailure({ nativeCode: "badRequest", message: "Invalid model" }).errorCode,
    ).toBe("badRequest");
  });
});
