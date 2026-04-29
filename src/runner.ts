/**
 * Detour runner: owns one independent in-memory pi-agent-core Agent per
 * detour, bound to the host model registry through streamSimple.
 */

import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Model, type Api } from "@earendil-works/pi-ai";
import { DEFAULT_LIMITS, type DetourLimits } from "./types.ts";

export type RunnerStatus = "idle" | "streaming" | "tool" | "stopped";

export interface RunnerSnapshot {
  status: RunnerStatus;
  /** Streaming text accumulated for the current turn. */
  streamingText: string;
  /** Short log of tool activity, e.g. "grep BM25 → 3 处". */
  toolLog: string[];
  /** Tool calls made for the current question. */
  toolCalls: number;
  /** Model requests made for the current question. */
  modelRequests: number;
  error?: string;
}

export interface RunnerOptions {
  model: Model<Api>;
  thinkingLevel?: string;
  systemPrompt: string;
  tools: AgentTool<any>[];
  streamFn: (model: Model<Api>, context: unknown, options?: unknown) => unknown;
  limits?: DetourLimits;
  onUpdate?: (snapshot: RunnerSnapshot) => void;
  /** Rebuild a request from a completed conversation (used by retry). */
  initialMessages?: unknown[];
}

interface RunnerTurn {
  question: string;
  answer: string;
  status: "complete" | "aborted" | "error";
  error?: string;
  toolLog: string[];
}

function textOfMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

function budgetErrorStream(model: Model<Api>, message: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const failed: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: message }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
  stream.push({ type: "error", reason: "error", error: failed });
  stream.end(failed);
  return stream;
}

export class DetourRunner {
  private agent: Agent;
  private options: RunnerOptions;
  private limits: DetourLimits;
  private snapshot: RunnerSnapshot;
  private unsubscribers: Array<() => void> = [];
  private disposed = false;
  private turnToolCalls = 0;
  private turnModelRequests = 0;
  private budgetMessage: string | undefined;

  constructor(options: RunnerOptions) {
    this.options = options;
    this.limits = options.limits ?? DEFAULT_LIMITS;
    this.snapshot = {
      status: "idle",
      streamingText: "",
      toolLog: [],
      toolCalls: 0,
      modelRequests: 0,
    };

    this.agent = new Agent({
      initialState: {
        // SAFETY: systemPrompt and tools become the leading system message in
        // the agent loop; the host type only requires the string and tool list.
        systemPrompt: options.systemPrompt,
        model: options.model,
        thinkingLevel: (options.thinkingLevel ?? "off") as never,
        tools: options.tools,
        messages: (options.initialMessages ?? []) as never,
      },
      beforeToolCall: async ({ toolCall }) => {
        if (this.turnToolCalls >= this.limits.maxToolCalls) {
          this.budgetMessage = `已达到工具调用上限（${this.limits.maxToolCalls} 次），停止继续调用；已查范围有限，可缩小问题后重试`;
          return { block: true, reason: this.budgetMessage, terminate: true };
        }
        this.turnToolCalls++;
        this.snapshot.toolCalls = this.turnToolCalls;
        this.snapshot.toolLog = [...this.snapshot.toolLog, `${toolCall.name} …`];
        this.emit();
        return undefined;
      },
      streamFn: (model, context, streamOptions) => {
        if (this.turnModelRequests >= this.limits.maxModelRequests) {
          this.budgetMessage = `已达到模型请求上限（${this.limits.maxModelRequests} 次），停止继续请求`;
          return budgetErrorStream(model, this.budgetMessage) as never;
        }
        this.turnModelRequests++;
        this.snapshot.modelRequests = this.turnModelRequests;
        // SAFETY: the host returns an AssistantMessageEventStream; the runner
        // only forwards it to the agent loop, which owns the concrete type.
        return options.streamFn(model, context, streamOptions) as never;
      },
    });

    this.bindEvents();
  }

  private bindEvents(): void {
    this.unsubscribers.push(
      this.agent.subscribe((event) => {
        if (this.disposed) return;
        switch (event.type) {
          case "agent_start":
            this.snapshot.status = "streaming";
            this.emit();
            break;
          case "message_update": {
            const assistantEvent = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
            if (assistantEvent?.type === "text_delta" && typeof assistantEvent.delta === "string") {
              this.snapshot.streamingText += assistantEvent.delta;
              this.emit();
            }
            break;
          }
          case "tool_execution_start": {
            this.snapshot.status = "tool";
            this.emit();
            break;
          }
          case "tool_execution_end": {
            const name = String((event as { toolName?: string }).toolName ?? "tool");
            const isError = Boolean((event as { isError?: boolean }).isError);
            const log = [...this.snapshot.toolLog];
            const pendingIndex = log.lastIndexOf(`${name} …`);
            if (pendingIndex >= 0) log[pendingIndex] = `${name} ${isError ? "×" : "✓"}`;
            else log.push(`${name} ${isError ? "×" : "✓"}`);
            this.snapshot.toolLog = log;
            this.snapshot.status = "streaming";
            this.emit();
            break;
          }
          case "agent_end": {
            this.emit();
            break;
          }
          default:
            break;
        }
      }),
    );
  }

  private emit(): void {
    this.options.onUpdate?.({ ...this.snapshot, toolLog: [...this.snapshot.toolLog] });
  }

  /** Reset the per-question budgets and streaming buffer. */
  private resetTurn(): void {
    this.turnToolCalls = 0;
    this.turnModelRequests = 0;
    this.budgetMessage = undefined;
    this.snapshot = {
      status: "streaming",
      streamingText: "",
      toolLog: [],
      toolCalls: 0,
      modelRequests: 0,
    };
  }

  /** Ask one question on this detour; resolves with the completed turn. */
  async ask(question: string): Promise<RunnerTurn> {
    if (this.disposed) throw new Error("支线已结束");
    this.resetTurn();
    this.emit();
    let error: string | undefined;
    try {
      await this.agent.prompt(question);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const messages = this.agent.state.messages as unknown[];
    const last = [...messages].reverse().find((message) => {
      // SAFETY: messages from the loop are plain records; read role defensively.
      const role = (message as { role?: unknown } | null)?.role;
      return role === "assistant" || role === "user";
    });
    let assistant: AssistantMessage | undefined = undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i] as { role?: string; stopReason?: string; content?: unknown } | null;
      if (message?.role === "assistant" && message.stopReason) {
        // SAFETY: an assistant message with a stopReason is a finalized reply
        // produced by the agent loop; textOfMessage reads its text blocks.
        assistant = message as unknown as AssistantMessage;
        break;
      }
    }
    let answer = "";
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i] as { role?: string; content?: unknown } | null;
      if (message?.role === "assistant") {
        const text = textOfMessage(message);
        if (text) {
          answer = text;
          break;
        }
      }
    }
    if (!answer) answer = textOfMessage(assistant ?? (last as unknown)) || this.snapshot.streamingText;
    const aborted = assistant?.stopReason === "aborted";
    const limited = this.budgetMessage !== undefined;
    const status: RunnerTurn["status"] = aborted ? "aborted" : error || limited || assistant?.stopReason === "error" ? "error" : "complete";
    const turn: RunnerTurn = {
      question,
      answer,
      status,
      error: error ?? (limited ? this.budgetMessage : status === "error" ? assistant?.errorMessage : undefined),
      toolLog: [...this.snapshot.toolLog],
    };
    this.snapshot.status = status === "complete" ? "idle" : "stopped";
    this.snapshot.error = turn.error;
    this.emit();
    return turn;
  }

  /** Cancel only this detour's current request. */
  abort(): void {
    if (this.snapshot.status === "idle") return;
    this.snapshot.status = "stopped";
    this.agent.abort();
    this.emit();
  }

  /** Free the detour agent and its subscriptions. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.agent.abort();
    } catch {
      // Aborting an idle agent is harmless.
    }
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
  }

  getSnapshot(): RunnerSnapshot {
    return { ...this.snapshot, toolLog: [...this.snapshot.toolLog] };
  }
}
