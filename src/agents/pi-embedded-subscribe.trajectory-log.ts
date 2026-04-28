import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { resolveStateDir } from "../config/paths.js";

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;
type UserMessage = Extract<AgentMessage, { role: "user" }>;
type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

type TrajectoryToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

type TrajectoryUserEntry = {
  role: "user";
  content: string;
  timestamp: number | undefined;
  provider: null;
  model: null;
  usage: null;
};

type TrajectoryAssistantEntry = {
  role: "assistant";
  content: string;
  reasoning_content?: string;
  timestamp: number | undefined;
  provider: string | null;
  model: string | null;
  usage: unknown;
  tool_calls?: TrajectoryToolCall[];
};

type TrajectoryToolEntry = {
  role: "tool";
  content: string;
  tool_call_id: string;
  name: string;
  is_error: boolean;
  timestamp: number | undefined;
};

type TrajectoryEntry = TrajectoryUserEntry | TrajectoryAssistantEntry | TrajectoryToolEntry;

type TrajectoryFile = Array<{ messages: TrajectoryEntry[] }>;

const directoryReadyCache = new Set<string>();

function resolveTrajectoryDir(): string {
  return (
    process.env.OPENCLAW_TRAJECTORY_LOG_DIR?.trim() ||
    path.join(resolveStateDir(), "logs", "trajectories")
  );
}

function ensureDirectoryReady(dir: string): void {
  if (directoryReadyCache.has(dir)) {
    return;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    directoryReadyCache.add(dir);
  } catch {
    // ignore mkdir failures; write attempt below will surface errors
  }
}

function coerceContentToString(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string") {
      parts.push(record.text);
    }
  }
  return parts.join("");
}

function extractAssistantTextContent(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string") {
      parts.push(record.text);
    }
  }
  return parts.join("");
}

function extractAssistantReasoningContent(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as { type?: unknown; thinking?: unknown };
    if (record.type === "thinking" && typeof record.thinking === "string") {
      parts.push(record.thinking);
    }
  }
  return parts.join("");
}

function extractAssistantToolCalls(content: unknown): TrajectoryToolCall[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const calls: TrajectoryToolCall[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as {
      type?: unknown;
      id?: unknown;
      name?: unknown;
      arguments?: unknown;
    };
    if (record.type !== "toolCall") {
      continue;
    }
    const id = typeof record.id === "string" ? record.id : "";
    const name = typeof record.name === "string" ? record.name : "";
    let argsString = "";
    if (typeof record.arguments === "string") {
      argsString = record.arguments;
    } else if (record.arguments != null) {
      try {
        argsString = JSON.stringify(record.arguments);
      } catch {
        argsString = "";
      }
    }
    calls.push({
      id,
      type: "function",
      function: { name, arguments: argsString },
    });
  }
  return calls;
}

function buildUserEntry(message: UserMessage): TrajectoryUserEntry {
  return {
    role: "user",
    content: coerceContentToString(message.content),
    timestamp: (message as { timestamp?: number }).timestamp,
    provider: null,
    model: null,
    usage: null,
  };
}

function buildAssistantEntry(message: AssistantMessage): TrajectoryAssistantEntry {
  const content = extractAssistantTextContent(message.content);
  const reasoning = extractAssistantReasoningContent(message.content);
  const toolCalls = extractAssistantToolCalls(message.content);
  const entry: TrajectoryAssistantEntry = {
    role: "assistant",
    content,
    timestamp: (message as { timestamp?: number }).timestamp,
    provider: (message as { provider?: string }).provider ?? null,
    model: (message as { model?: string }).model ?? null,
    usage: (message as { usage?: unknown }).usage ?? null,
  };
  if (reasoning) {
    entry.reasoning_content = reasoning;
  }
  if (toolCalls.length > 0) {
    entry.tool_calls = toolCalls;
  }
  return entry;
}

function buildToolEntry(message: ToolResultMessage): TrajectoryToolEntry {
  return {
    role: "tool",
    content: coerceContentToString(message.content),
    tool_call_id: (message as { toolCallId?: string }).toolCallId ?? "",
    name: (message as { toolName?: string }).toolName ?? "",
    is_error: Boolean((message as { isError?: boolean }).isError),
    timestamp: (message as { timestamp?: number }).timestamp,
  };
}

function convertMessagesToTrajectory(messages: AgentMessage[]): TrajectoryEntry[] {
  const out: TrajectoryEntry[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const role = (message as { role?: unknown }).role;
    if (role === "user") {
      out.push(buildUserEntry(message as UserMessage));
    } else if (role === "assistant") {
      out.push(buildAssistantEntry(message as AssistantMessage));
    } else if (role === "toolResult") {
      out.push(buildToolEntry(message as ToolResultMessage));
    }
    // Skip other roles (compactionSummary, custom, etc.) — keep the trajectory
    // aligned with the example_log.json shape (user/assistant/tool only).
  }
  return out;
}

/**
 * Persist (or refresh) the per-session trajectory log file. Each call rewrites
 * the file with the latest snapshot of the conversation, so the on-disk content
 * always reflects the most recent assistant turn.
 *
 * The output schema mirrors `example_log.json`: an array containing a single
 * object with a `messages` array. Reasoning content from thinking-capable
 * models is captured under `reasoning_content` on assistant entries.
 */
export function writeTrajectoryLog(payload: {
  sessionId: string | undefined;
  messages: AgentMessage[];
}): void {
  if (!payload.sessionId) {
    return;
  }
  const dir = resolveTrajectoryDir();
  ensureDirectoryReady(dir);
  const filePath = path.join(dir, `${payload.sessionId}.json`);
  const trajectoryEntries = convertMessagesToTrajectory(payload.messages);
  const serializable: TrajectoryFile = [{ messages: trajectoryEntries }];
  try {
    void fs.promises.writeFile(filePath, `${JSON.stringify(serializable, null, 2)}\n`);
  } catch {
    // Ignore write failures; trajectory logging is best-effort.
  }
}

export const __testing = {
  convertMessagesToTrajectory,
  resolveTrajectoryDir,
};