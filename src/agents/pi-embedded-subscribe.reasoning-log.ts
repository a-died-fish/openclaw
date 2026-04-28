import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";

let logReady = false;

function resolveReasoningLogPath(): string {
  return (
    process.env.OPENCLAW_REASONING_LOG_PATH?.trim() ||
    path.join(resolveStateDir(), "logs", "reasoning.jsonl")
  );
}

/**
 * Log reasoning/thinking content from model responses to a dedicated log file.
 * Always active — no env flag required.
 */
export function appendReasoningLog(payload: {
  sessionId?: string;
  runId?: string;
  provider?: string;
  model?: string;
  thinking: string;
}) {
  if (!payload.thinking.trim()) {
    return;
  }
  const logPath = resolveReasoningLogPath();
  if (!logReady) {
    logReady = true;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
    } catch {
      // ignore mkdir failures
    }
  }
  try {
    const entry = {
      ts: new Date().toISOString(),
      sessionId: payload.sessionId,
      runId: payload.runId,
      provider: payload.provider,
      model: payload.model,
      thinking: payload.thinking,
    };
    void fs.promises.appendFile(logPath, `${JSON.stringify(entry)}\n`);
  } catch {
    // ignore write failures
  }
}