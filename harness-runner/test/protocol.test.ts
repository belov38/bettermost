import { describe, expect, it } from "vitest";

import { decodeServerFrame, encodeFrame, makeFrame } from "../src/protocol/codec.js";

describe("protocol codec", () => {
  it("creates and encodes runner wire envelopes with optional seq", () => {
    const runless = makeFrame(
      "runner.heartbeat",
      {
        environment_id: "env1",
        active_run_ids: ["run1"],
        loaded_thread_ids: ["th1"],
        uptime_seconds: 42,
      },
      { id: "msg_1", ts: 1733270000000 },
    );
    expect(JSON.parse(encodeFrame(runless))).toEqual({
      id: "msg_1",
      type: "runner.heartbeat",
      ts: 1733270000000,
      payload: {
        environment_id: "env1",
        active_run_ids: ["run1"],
        loaded_thread_ids: ["th1"],
        uptime_seconds: 42,
      },
    });

    const runEvent = makeFrame(
      "runner.event",
      {
        kind: "text.delta",
        thread_id: "th1",
        run_id: "run1",
        data: { delta: "hello" },
      },
      { id: "msg_2", ts: 1733270000001, seq: 1 },
    );
    expect(JSON.parse(encodeFrame(runEvent))).toEqual({
      id: "msg_2",
      type: "runner.event",
      ts: 1733270000001,
      seq: 1,
      payload: {
        kind: "text.delta",
        thread_id: "th1",
        run_id: "run1",
        data: { delta: "hello" },
      },
    });
  });

  it("decodes valid server.ack frames (single run and hello acked_runs)", () => {
    const single = decodeServerFrame(
      JSON.stringify({
        id: "srv_1",
        type: "server.ack",
        ts: 1733270000100,
        payload: { run_id: "run_1", ack_seq: 7 },
      }),
    );
    expect(single.type).toBe("server.ack");
    if (single.type === "server.ack") {
      expect(single.payload.run_id).toBe("run_1");
      expect(single.payload.ack_seq).toBe(7);
    }

    const helloAck = decodeServerFrame(
      JSON.stringify({
        id: "srv_2",
        type: "server.ack",
        ts: 1733270000200,
        payload: {
          ref_id: "msg_hello",
          acked_runs: [{ run_id: "run_1", last_acked_seq: 5 }],
        },
      }),
    );
    expect(helloAck.type).toBe("server.ack");
    if (helloAck.type === "server.ack") {
      expect(helloAck.payload.acked_runs).toEqual([{ run_id: "run_1", last_acked_seq: 5 }]);
    }
  });

  it("decodes valid server.start_turn with handoff and server control commands", () => {
    const startTurn = decodeServerFrame(
      JSON.stringify({
        id: "srv_3",
        type: "server.start_turn",
        ts: 1733270000300,
        payload: {
          run_id: "run_1",
          thread_id: "th_1",
          driver_kind: "codex",
          provider_instance_id: "pi_1",
          model: "gpt-5-codex",
          reasoning_effort: "high",
          runtime_mode: "auto-accept-edits",
          interaction_mode: "plan",
          cwd: "repo",
          prompt: "Fix tests",
          attachments: [
            { id: "file_1", name: "spec.md", mime_type: "text/markdown", size: 1024 },
          ],
          scoped_run_token: "bmrt_payload.signature1234567890",
          api_base_url: "https://chat.example.com/api/v4",
          mcp_url: "https://chat.example.com/api/v4/harness/mcp",
          handoff: {
            reason: "driver_switch",
            summary: "Previously discussed auth refactor",
            recent_turns: [{ role: "user", content: "Refactor auth" }],
          },
        },
      }),
    );
    expect(startTurn.type).toBe("server.start_turn");
    if (startTurn.type === "server.start_turn") {
      expect(startTurn.payload.reasoning_effort).toBe("high");
      expect(startTurn.payload.handoff?.reason).toBe("driver_switch");
      expect(startTurn.payload.interaction_mode).toBe("plan");
      expect(startTurn.payload.attachments).toEqual([
        { id: "file_1", name: "spec.md", mime_type: "text/markdown", size: 1024 },
      ]);
      expect(startTurn.payload.scoped_run_token).toBe("bmrt_payload.signature1234567890");
      expect(startTurn.payload.api_base_url).toBe("https://chat.example.com/api/v4");
      expect(startTurn.payload.mcp_url).toBe("https://chat.example.com/api/v4/harness/mcp");
    }

    const respond = decodeServerFrame(
      JSON.stringify({
        id: "srv_4",
        type: "server.respond_request",
        ts: 1733270000400,
        payload: {
          request_id: "req_1",
          run_id: "run_1",
          thread_id: "th_1",
          native_request_id: "call_1",
          status: "approved",
          response: { decision: "accept" },
        },
      }),
    );
    expect(respond.type).toBe("server.respond_request");

    const steer = decodeServerFrame(
      JSON.stringify({
        id: "srv_5",
        type: "server.steer_turn",
        ts: 1733270000500,
        payload: { run_id: "run_1", thread_id: "th_1", message: "Focus on unit tests" },
      }),
    );
    expect(steer.type).toBe("server.steer_turn");

    const interrupt = decodeServerFrame(
      JSON.stringify({
        id: "srv_6",
        type: "server.interrupt_turn",
        ts: 1733270000600,
        payload: { run_id: "run_1", thread_id: "th_1", reason: "user_stop" },
      }),
    );
    expect(interrupt.type).toBe("server.interrupt_turn");

    const unload = decodeServerFrame(
      JSON.stringify({
        id: "srv_7",
        type: "server.unload_thread",
        ts: 1733270000700,
        payload: { thread_id: "th_1", driver_kind: "codex", native_thread_id: "nth_1" },
      }),
    );
    expect(unload.type).toBe("server.unload_thread");

    const title = decodeServerFrame(
      JSON.stringify({
        id: "srv_8",
        type: "server.generate_title",
        ts: 1733270000800,
        payload: {
          thread_id: "th_1",
          driver_kind: "codex",
          prompt_excerpt: "How do I fix OAuth?",
          response_excerpt: "Update the redirect URI.",
        },
      }),
    );
    expect(title.type).toBe("server.generate_title");

    const probe = decodeServerFrame(
      JSON.stringify({
        id: "srv_9",
        type: "server.probe_providers",
        ts: 1733270000900,
        payload: { drivers: ["codex"] },
      }),
    );
    expect(probe.type).toBe("server.probe_providers");
  });

  it("rejects malformed frames, unknown types, and invalid payload fields", () => {
    expect(() => decodeServerFrame("{bad json")).toThrow(/JSON/);
    expect(() => decodeServerFrame(JSON.stringify({ type: "server.ack", payload: {} }))).toThrow(
      /id/,
    );
    expect(() =>
      decodeServerFrame(
        JSON.stringify({ id: "1", type: "server.unknown", ts: 1, payload: {} }),
      ),
    ).toThrow(/unknown/i);
    expect(() =>
      decodeServerFrame(
        JSON.stringify({
          id: "2",
          type: "server.start_turn",
          ts: 1,
          payload: {
            run_id: "r1",
            thread_id: "t1",
            driver_kind: "invalid-driver",
            prompt: "hi",
          },
        }),
      ),
    ).toThrow(/driver_kind/);
    expect(() =>
      decodeServerFrame(
        JSON.stringify({
          id: "3",
          type: "server.respond_request",
          ts: 1,
          payload: {
            request_id: "req1",
            run_id: "r1",
            thread_id: "t1",
            native_request_id: "n1",
            status: "pending",
            response: {},
          },
        }),
      ),
    ).toThrow(/status/);
  });

  it("accepts the antigravity driver kind and installing provider status", () => {
    const startTurn = decodeServerFrame(
      JSON.stringify({
        id: "srv_ag",
        type: "server.start_turn",
        ts: 1733270000400,
        payload: {
          run_id: "run_ag",
          thread_id: "th_ag",
          driver_kind: "antigravity",
          prompt: "hi",
        },
      }),
    );
    expect(startTurn.type).toBe("server.start_turn");
    if (startTurn.type === "server.start_turn") {
      expect(startTurn.payload.driver_kind).toBe("antigravity");
    }

    const probed = makeFrame(
      "runner.event",
      {
        thread_id: "",
        kind: "providers.probed",
        data: {
          providers: [{ driver_kind: "antigravity", status: "installing" }],
        },
      },
      { id: "msg_ag", ts: 1733270000500 },
    );
    expect(JSON.parse(encodeFrame(probed)).payload.data.providers[0]).toEqual({
      driver_kind: "antigravity",
      status: "installing",
    });
  });

  it("defaults omitted runtime_mode to full-access on server.start_turn", () => {
    const decoded = decodeServerFrame(
      JSON.stringify({
        id: "srv_default_mode",
        type: "server.start_turn",
        ts: 1733270000400,
        payload: {
          run_id: "run_default",
          thread_id: "th_default",
          driver_kind: "claude",
          prompt: "Summarize workspace",
        },
      }),
    );
    expect(decoded.type).toBe("server.start_turn");
    if (decoded.type === "server.start_turn") {
      expect(decoded.payload.runtime_mode).toBe("full-access");
      expect(decoded.payload.interaction_mode).toBe("default");
      expect(decoded.payload.background_compaction_enabled).toBeUndefined();
    }

    const withBg = decodeServerFrame(
      JSON.stringify({
        id: "srv_bg_flag",
        type: "server.start_turn",
        ts: 1733270000401,
        payload: {
          run_id: "run_bg",
          thread_id: "th_bg",
          driver_kind: "claude",
          prompt: "Hi",
          background_compaction_enabled: true,
        },
      }),
    );
    expect(withBg.type).toBe("server.start_turn");
    if (withBg.type === "server.start_turn") {
      expect(withBg.payload.background_compaction_enabled).toBe(true);
    }

    expect(() =>
      decodeServerFrame(
        JSON.stringify({
          id: "srv_bg_bad",
          type: "server.start_turn",
          ts: 1733270000402,
          payload: {
            run_id: "run_bg",
            thread_id: "th_bg",
            driver_kind: "claude",
            prompt: "Hi",
            background_compaction_enabled: "yes",
          },
        }),
      ),
    ).toThrow(/background_compaction_enabled/);
  });

  it("accepts the acp driver kind and optional instance_key on turn, unload, and title frames", () => {
    const startTurn = decodeServerFrame(
      JSON.stringify({
        id: "srv_acp_1",
        type: "server.start_turn",
        ts: 1733270000401,
        payload: {
          run_id: "run_acp_1",
          thread_id: "th_acp_1",
          driver_kind: "acp",
          instance_key: "github-copilot-cli",
          prompt: "hello",
        },
      }),
    );
    expect(startTurn.type).toBe("server.start_turn");
    if (startTurn.type === "server.start_turn") {
      expect(startTurn.payload.driver_kind).toBe("acp");
      expect(startTurn.payload.instance_key).toBe("github-copilot-cli");
    }

    const unload = decodeServerFrame(
      JSON.stringify({
        id: "srv_acp_2",
        type: "server.unload_thread",
        ts: 1733270000402,
        payload: {
          thread_id: "th_acp_1",
          driver_kind: "acp",
          instance_key: "github-copilot-cli",
        },
      }),
    );
    expect(unload.type).toBe("server.unload_thread");
    if (unload.type === "server.unload_thread") {
      expect(unload.payload.instance_key).toBe("github-copilot-cli");
    }

    const genTitle = decodeServerFrame(
      JSON.stringify({
        id: "srv_acp_3",
        type: "server.generate_title",
        ts: 1733270000403,
        payload: {
          thread_id: "th_acp_1",
          driver_kind: "acp",
          instance_key: "github-copilot-cli",
          prompt_excerpt: "hi",
          response_excerpt: "hello",
        },
      }),
    );
    expect(genTitle.type).toBe("server.generate_title");
    if (genTitle.type === "server.generate_title") {
      expect(genTitle.payload.instance_key).toBe("github-copilot-cli");
    }
  });
});
