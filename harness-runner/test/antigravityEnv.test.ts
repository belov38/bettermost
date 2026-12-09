import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_MANAGED_AUTH_FILENAME,
  antigravityAcpArgs,
  buildAntigravityChildEnv,
  readManagedAntigravityAuth,
  resolveAntigravityHome,
} from "../src/drivers/antigravity/env.js";

const HOME = "/state/antigravity/gemini";
const noCa = () => false;
const hasCa = () => true;

describe("buildAntigravityChildEnv", () => {
  it("strips ambient credentials case-insensitively and sets constants", () => {
    const env = buildAntigravityChildEnv({
      geminiHome: HOME,
      exists: noCa,
      sourceEnv: {
        PATH: "/usr/bin",
        GEMINI_API_KEY: "a",
        google_api_key: "b",
        GOOGLE_APPLICATION_CREDENTIALS: "/c.json",
        GOOGLE_CLOUD_PROJECT: "p",
        GOOGLE_CLOUD_LOCATION: "l",
        GOOGLE_GENAI_USE_VERTEXAI: "1",
        GEMINI_HOME: "/other",
        BETTERMOST_RUNNER_TOKEN: "t",
      },
    });
    expect(env.PATH).toBe("/usr/bin");
    for (const k of ["GEMINI_API_KEY", "google_api_key", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_GENAI_USE_VERTEXAI", "BETTERMOST_RUNNER_TOKEN"]) {
      expect(env[k]).toBeUndefined();
    }
    expect(env.GEMINI_HOME).toBe(HOME);
    expect(env.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(env.PYTHONUNBUFFERED).toBe("1");
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env.HOME).toBeUndefined();
  });

  it("sets SSH_CONNECTION for every auth method and when auth is undefined", () => {
    for (const auth of [undefined, { method: "oauth-personal" as const }, { method: "gemini-api-key" as const, apiKey: "k" }, { method: "agent-platform" as const, apiKey: "k" }]) {
      const env = buildAntigravityChildEnv({ geminiHome: HOME, auth, sourceEnv: {}, exists: noCa });
      expect(env.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    }
  });

  it("keeps an inherited SSH_CONNECTION", () => {
    const env = buildAntigravityChildEnv({ geminiHome: HOME, sourceEnv: { SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22" }, exists: noCa });
    expect(env.SSH_CONNECTION).toBe("1.2.3.4 1 5.6.7.8 22");
  });

  it("maps api keys per method", () => {
    const g = buildAntigravityChildEnv({ geminiHome: HOME, auth: { method: "gemini-api-key", apiKey: "gk" }, sourceEnv: {}, exists: noCa });
    expect(g.GEMINI_API_KEY).toBe("gk");
    expect(g.GOOGLE_API_KEY).toBeUndefined();
    const a = buildAntigravityChildEnv({ geminiHome: HOME, auth: { method: "agent-platform", apiKey: "ak" }, sourceEnv: {}, exists: noCa });
    expect(a.GOOGLE_API_KEY).toBe("ak");
    expect(a.GEMINI_API_KEY).toBeUndefined();
  });

  it("sets SSL_CERT_FILE only when unset and the bundle exists", () => {
    const set = (sourceEnv: NodeJS.ProcessEnv, exists: (p: string) => boolean) =>
      buildAntigravityChildEnv({ geminiHome: HOME, sourceEnv, exists }).SSL_CERT_FILE;
    expect(set({}, hasCa)).toBe("/etc/ssl/certs/ca-certificates.crt");
    expect(set({}, noCa)).toBeUndefined();
    expect(set({ SSL_CERT_FILE: "/mine" }, hasCa)).toBe("/mine");
    expect(set({ SSL_CERT_DIR: "/dir" }, hasCa)).toBeUndefined();
  });
});

describe("managed auth file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-env-"));
  const write = (text: string) => fs.writeFileSync(path.join(dir, ANTIGRAVITY_MANAGED_AUTH_FILENAME), text);

  it("reads valid, rejects missing, invalid and unknown", () => {
    expect(readManagedAntigravityAuth(dir)).toBeUndefined();
    write("{nope");
    expect(readManagedAntigravityAuth(dir)).toBeUndefined();
    write('{"method":"oauth-business"}');
    expect(readManagedAntigravityAuth(dir)).toBeUndefined();
    write('{"method":"gemini-api-key","apiKey":"k"}');
    expect(readManagedAntigravityAuth(dir)).toEqual({ method: "gemini-api-key", apiKey: "k" });
    write('{"method":"oauth-personal"}');
    expect(readManagedAntigravityAuth(dir)).toEqual({ method: "oauth-personal" });
  });
});

describe("paths and args", () => {
  it("resolves home and args", () => {
    expect(resolveAntigravityHome("/s")).toBe("/s/antigravity/gemini");
    expect(antigravityAcpArgs("/h")).toEqual(["acp", "--gemini-dir", "/h", "--app-data-dir", "antigravity-acp"]);
    expect(antigravityAcpArgs("/h", { login: true }).at(-1)).toBe("--login");
  });
});
