/**
 * Detour controller: owns the current detour for one main session.
 *
 * Separates three concerns:
 * - owner: which main session and extension instance this detour belongs to
 * - view: whether the panel is currently open
 * - run: whether the detour is idle, generating or calling tools
 *
 * Every async callback checks the owner, detour id and request id before
 * writing state, so late results from an old request or old session are dropped.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { RunnerSnapshot } from "./runner.ts";
import type { Background } from "./context.ts";

export interface Owner {
  sessionId: string;
  instanceId: number;
}

export type RunState = "idle" | "generating" | "tool" | "stopping";

export interface DetourTurn {
  id: number;
  question: string;
  answer: string;
  status: "complete" | "aborted" | "error";
  error?: string;
  toolLog: string[];
}

export interface RunnerLike {
  ask(question: string): Promise<{ question: string; answer: string; status: DetourTurn["status"]; error?: string; toolLog: string[] }>;
  abort(): void;
  dispose(): void;
  getSnapshot(): RunnerSnapshot;
  setOnUpdate(listener: ((snapshot: RunnerSnapshot) => void) | undefined): void;
}

export type RunnerFactory = (options: { initialMessages?: AgentMessage[] }) => RunnerLike;

export interface ControllerState {
  owner: Owner;
  viewOpen: boolean;
  run: RunState;
  turns: DetourTurn[];
  currentTurnId: number | undefined;
  /** Unsent follow-up input; kept across panel close/reopen. */
  draft: string;
  background: Background;
  snapshot: RunnerSnapshot;
  pendingQuestion: string | undefined;
  error?: string;
}

export class DetourController {
  private state: ControllerState;
  private runner: RunnerLike | undefined;
  private detourSeq = 0;
  private turnSeq = 0;
  private requestSeq = 0;
  private disposed = false;
  private listeners = new Set<(state: ControllerState) => void>();
  private factory: RunnerFactory;

  constructor(options: { owner: Owner; background: Background; factory: RunnerFactory }) {
    this.factory = options.factory;
    this.state = {
      owner: options.owner,
      viewOpen: false,
      run: "idle",
      turns: [],
      currentTurnId: undefined,
      draft: "",
      background: options.background,
      snapshot: { status: "idle", streamingText: "", toolLog: [], toolCalls: 0, modelRequests: 0 },
      pendingQuestion: undefined,
    };
  }

  onChange(listener: (state: ControllerState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): ControllerState {
    return {
      ...this.state,
      turns: this.state.turns.map((turn) => ({ ...turn, toolLog: [...turn.toolLog] })),
      snapshot: { ...this.state.snapshot, toolLog: [...this.state.snapshot.toolLog] },
    };
  }

  private emit(): void {
    if (this.disposed) return;
    const state = this.getState();
    for (const listener of this.listeners) listener(state);
  }

  private setView(open: boolean): void {
    this.state = { ...this.state, viewOpen: open };
    this.emit();
  }

  openView(): void {
    this.setView(true);
  }

  closeView(): void {
    this.setView(false);
  }

  get isGenerating(): boolean {
    return this.state.run === "generating" || this.state.run === "tool" || this.state.run === "stopping";
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private ensureRunner(initialMessages?: AgentMessage[]): RunnerLike {
    if (!this.runner) {
      this.detourSeq++;
      this.runner = this.factory({ initialMessages });
    }
    return this.runner;
  }

  /**
   * Start asking a question on this detour.
   * A new question while one is running is kept as pending input, never submitted twice.
   */
  async ask(question: string): Promise<void> {
    const trimmed = question.trim();
    if (!trimmed || this.disposed) return;
    if (this.isGenerating) {
      this.state = { ...this.state, pendingQuestion: trimmed };
      this.emit();
      return;
    }

    const runner = this.ensureRunner();
    const requestId = ++this.requestSeq;
    const turnId = ++this.turnSeq;
    const detourId = this.detourSeq;
    this.state = {
      ...this.state,
      run: "generating",
      currentTurnId: turnId,
      error: undefined,
      turns: [...this.state.turns, { id: turnId, question: trimmed, answer: "", status: "complete", toolLog: [] }],
    };
    this.emit();

    const snapshotHandler = (snapshot: RunnerSnapshot) => {
      if (!this.isCurrent(detourId, requestId)) return;
      this.state = {
        ...this.state,
        snapshot,
        run: snapshot.status === "tool" ? "tool" : snapshot.status === "streaming" ? "generating" : this.state.run,
      };
      this.emit();
    };
    runner.setOnUpdate(snapshotHandler);

    try {
      const result = await runner.ask(trimmed);
      if (!this.isCurrent(detourId, requestId)) return;
      this.replaceTurn(turnId, {
        question: result.question,
        answer: result.answer,
        status: result.status,
        error: result.error,
        toolLog: result.toolLog,
      });
      this.state = {
        ...this.state,
        run: "idle",
        currentTurnId: undefined,
        snapshot: { ...this.state.snapshot, status: "idle" },
        error: result.error,
      };
      this.emit();
    } catch (error) {
      if (!this.isCurrent(detourId, requestId)) return;
      const message = error instanceof Error ? error.message : String(error);
      this.replaceTurn(turnId, { question: trimmed, answer: this.state.snapshot.streamingText, status: "error", error: message, toolLog: this.state.snapshot.toolLog });
      this.state = { ...this.state, run: "idle", currentTurnId: undefined, error: message };
      this.emit();
    }
    this.drainPending(detourId);
  }

  /** Ask the question kept while the detour was busy, once the previous turn ended. */
  private drainPending(detourId: number): void {
    if (this.disposed || this.detourSeq !== detourId) return;
    const pending = this.state.pendingQuestion;
    if (!pending) return;
    this.state = { ...this.state, pendingQuestion: undefined };
    this.emit();
    void this.ask(pending);
  }

  private isCurrent(detourId: number, requestId: number): boolean {
    return !this.disposed && this.detourSeq === detourId && this.requestSeq === requestId;
  }

  private replaceTurn(turnId: number, patch: Partial<DetourTurn>): void {
    this.state = {
      ...this.state,
      turns: this.state.turns.map((turn) => (turn.id === turnId ? { ...turn, ...patch } : turn)),
    };
  }

  /** Stop only the current detour request; completed turns are kept. */
  stop(): void {
    if (this.state.run === "idle" || this.state.run === "stopping") return;
    this.state = { ...this.state, run: "stopping" };
    this.emit();
    this.runner?.abort();
  }

  /**
   * Retry the last incomplete turn from the last complete conversation and
   * the same question, discarding half answers and unpaired tool calls.
   */
  async retry(): Promise<void> {
    if (this.isGenerating || this.disposed) return;
    const last = this.state.turns.at(-1);
    if (!last || last.status === "complete") return;
    const completed = this.state.turns.filter((turn) => turn.status === "complete");
    const history: AgentMessage[] = [];
    for (const turn of completed) {
      history.push({ role: "user", content: [{ type: "text", text: turn.question }], timestamp: Date.now() });
      history.push({
        role: "assistant",
        content: [{ type: "text", text: turn.answer }],
        api: "detour",
        provider: "detour",
        model: "detour",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      });
    }
    this.disposeRunner();
    this.state = { ...this.state, turns: completed, error: undefined };
    this.emit();
    this.ensureRunner(history);
    await this.ask(last.question);
  }

  /** End the detour: stop the request, drop temporary state and clear the thread. */
  end(): void {
    this.requestSeq++;
    this.disposeRunner();
    this.state = {
      ...this.state,
      turns: [],
      run: "idle",
      currentTurnId: undefined,
      pendingQuestion: undefined,
      draft: "",
      error: undefined,
      snapshot: { status: "idle", streamingText: "", toolLog: [], toolCalls: 0, modelRequests: 0 },
    };
    this.emit();
  }

  private disposeRunner(): void {
    if (!this.runner) return;
    try {
      this.runner.setOnUpdate(undefined);
      this.runner.dispose();
    } catch {
      // Disposing an already stopped runner is harmless.
    }
    this.runner = undefined;
  }

  /** Destroy this controller on session switch, reload, new session or exit. */
  dispose(): void {
    if (this.disposed) return;
    this.requestSeq++;
    this.disposed = true;
    this.disposeRunner();
    this.listeners.clear();
  }

  setDraft(text: string): void {
    if (this.state.draft === text) return;
    this.state = { ...this.state, draft: text };
  }

}

export type { RunnerSnapshot };
