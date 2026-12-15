import type { ClientApp } from "@agentclientprotocol/sdk";

import type { ProcessLedger } from "../../core/processLedger.js";
import {
  openAcpConnection,
  type AcpConnectionHandle,
  type AcpProcessExitInfo,
} from "../acp/acpConnection.js";
import { antigravityAcpArgs } from "./env.js";

export type { AcpConnectionHandle, AcpProcessExitInfo };

export interface OpenAgyConnectionOptions {
  readonly executable: string;
  readonly geminiHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Configured ClientApp (handlers for session/update, request_permission, ...). */
  readonly client: ClientApp;
  readonly processLedger?: ProcessLedger;
  readonly login?: boolean;
  readonly clientVersion?: string;
  /** Receives each stderr line; stderr never reaches the JSON-RPC parser. */
  readonly onStderr?: (line: string) => void;
  /** Optional abort signal to cancel startup / initialize and terminate the child cleanly. */
  readonly signal?: AbortSignal;
}

export function openAgyConnection(opts: OpenAgyConnectionOptions): Promise<AcpConnectionHandle> {
  const args = antigravityAcpArgs(opts.geminiHome, opts.login ? { login: true } : undefined);
  return openAcpConnection({
    executable: opts.executable,
    args,
    cwd: opts.cwd,
    env: opts.env,
    client: opts.client,
    label: "agy",
    ...(opts.processLedger ? { processLedger: opts.processLedger } : {}),
    ...(opts.clientVersion ? { clientVersion: opts.clientVersion } : {}),
    ...(opts.onStderr ? { onStderr: opts.onStderr } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}
