import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type JsonObject } from "@earendil-works/pi-ai";

export const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function tempProject(prefix = "pi-detour-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "detour@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "detour"], { cwd: dir });
}

export function writeFile(dir: string, relativePath: string, content: string): string {
  const absolute = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return absolute;
}

function baseAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: ZERO_USAGE,
    stopReason: "pending",
    timestamp: Date.now(),
    ...overrides,
  };
}

export interface TextStreamOptions {
  /** Delay between chunks, in ms. */
  chunkDelayMs?: number;
  /** Wait for this signal before finishing; rejects with abort when aborted. */
  signal?: AbortSignal;
  /** Split text into chunks of this size. */
  chunkSize?: number;
  /** Emit an error event instead of finishing. */
  errorMessage?: string;
}

/** A controlled model stream that emits `text` as deltas and then stops. */
export function textStream(text: string, options: TextStreamOptions = {}): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial = baseAssistant({ content: [{ type: "text", text: "" }] });
  const chunkSize = options.chunkSize ?? Math.max(1, Math.ceil(text.length / 3) || 1);
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) chunks.push(text.slice(i, i + chunkSize));

  const run = async () => {
    if (options.signal?.aborted) {
      stream.push({ type: "error", reason: "aborted", error: baseAssistant({ stopReason: "aborted", errorMessage: "Request was aborted" }) });
      return;
    }
    stream.push({ type: "start", partial: { ...partial } });
    for (const chunk of chunks) {
      if (options.chunkDelayMs) await sleep(options.chunkDelayMs);
      if (options.signal?.aborted) {
        stream.push({ type: "error", reason: "aborted", error: baseAssistant({ stopReason: "aborted", errorMessage: "Request was aborted" }) });
        return;
      }
      const block = partial.content[0];
      if (block && block.type === "text") block.text += chunk;
      stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial: { ...partial } });
    }
    if (options.errorMessage) {
      const failed = baseAssistant({ stopReason: "error", errorMessage: options.errorMessage, content: [] });
      stream.push({ type: "error", reason: "error", error: failed });
      return;
    }
    const final = baseAssistant({ stopReason: "stop", content: [{ type: "text", text }] });
    stream.push({ type: "done", reason: "stop", message: final });
    stream.end(final);
  };
  void run();
  return stream;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait until predicate is true or fail after `timeoutMs`. */
export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("waitFor timed out");
}

/** Build a tool-call AssistantMessage (for runner tool loop tests). */
export function toolCallMessage(name: string, args: JsonObject, id = "call-1"): AssistantMessage {
  return baseAssistant({
    content: [{ type: "toolCall", id, name, arguments: args }],
    stopReason: "toolUse",
  });
}

export { baseAssistant };

/** A controlled stream that emits one tool call and ends with stopReason toolUse. */
export function toolCallStream(name: string, args: JsonObject, id = "call-1"): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial = baseAssistant({ content: [{ type: "toolCall", id, name, arguments: {} }] });
  const final = baseAssistant({ content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" });
  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...partial } });
    stream.push({ type: "toolcall_start", contentIndex: 0, partial: { ...partial } });
    stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id, name, arguments: args }, partial: { ...final } });
    stream.push({ type: "done", reason: "toolUse", message: final });
    stream.end(final);
  });
  return stream;
}
