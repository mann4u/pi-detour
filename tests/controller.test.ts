import { describe, expect, it } from "vitest";
import { DetourController, type RunnerLike } from "../src/controller.ts";

const BACKGROUND = { missingLastRound: true, notes: [] as string[] };

type FakeOutcome = { question: string; answer: string; status: "complete" | "aborted" | "error"; error?: string; toolLog: string[] };

class FakeRunner implements RunnerLike {
  calls: string[] = [];
  abortCount = 0;
  disposeCount = 0;
  private resolveAsk: ((value: FakeOutcome) => void) | undefined;
  private currentQuestion = "";
  private listener: ((snapshot: ReturnType<FakeRunner["getSnapshot"]>) => void) | undefined;

  setOnUpdate(listener: ((snapshot: ReturnType<FakeRunner["getSnapshot"]>) => void) | undefined): void {
    this.listener = listener;
  }

  ask(question: string): Promise<FakeOutcome> {
    this.calls.push(question);
    this.currentQuestion = question;
    return new Promise((resolve) => {
      this.resolveAsk = resolve;
    });
  }

  abort(): void {
    this.abortCount++;
  }

  dispose(): void {
    this.disposeCount++;
  }

  getSnapshot() {
    return { status: "idle" as const, streamingText: "", toolLog: [], toolCalls: 0, modelRequests: 0 };
  }

  finish(status: FakeOutcome["status"] = "complete", answer = "答"): void {
    this.resolveAsk?.({ question: this.currentQuestion, answer, status, toolLog: [] });
    this.resolveAsk = undefined;
  }
}

function makeController(fake = new FakeRunner()) {
  const controller = new DetourController({
    owner: { sessionId: "session-1", instanceId: 1 },
    background: BACKGROUND,
    factory: () => fake,
  });
  return { controller, fake };
}

describe("DetourController", () => {
  it("starts a question, records the turn and returns to idle on completion", async () => {
    const { controller, fake } = makeController();
    const promise = controller.ask("这个项目在哪里设置参数？");
    await Promise.resolve();
    expect(controller.getState().run).toBe("generating");
    expect(fake.calls).toEqual(["这个项目在哪里设置参数？"]);
    fake.finish("complete", "参数 b 在 src/ranking.ts 第 42 行。");
    await promise;
    const state = controller.getState();
    expect(state.run).toBe("idle");
    expect(state.turns.at(-1)?.answer).toContain("第 42 行");
    expect(state.turns.at(-1)?.status).toBe("complete");
  });

  it("keeps a new question as pending input while one is running, without double submission", async () => {
    const { controller, fake } = makeController();
    const first = controller.ask("问题一");
    await Promise.resolve();
    await controller.ask("问题二");
    expect(fake.calls).toEqual(["问题一"]);
    expect(controller.getState().pendingQuestion).toBe("问题二");
    fake.finish("complete", "回答一");
    await first;
    await Promise.resolve();
    expect(fake.calls).toEqual(["问题一", "问题二"]);
  });

  it("stop only aborts the detour request and preserves completed turns", async () => {
    const { controller, fake } = makeController();
    const promise = controller.ask("问题");
    await Promise.resolve();
    controller.stop();
    expect(fake.abortCount).toBe(1);
    expect(controller.getState().run).toBe("stopping");
    fake.finish("aborted", "半段");
    await promise;
    expect(controller.getState().turns.at(-1)?.status).toBe("aborted");
    expect(controller.getState().run).toBe("idle");
  });

  it("drops late callbacks from an earlier request", async () => {
    const { controller, fake } = makeController();
    const promise = controller.ask("问题一");
    await Promise.resolve();
    controller.end();
    fake.finish("complete", "迟到的回答");
    await promise;
    expect(controller.getState().turns).toEqual([]);
  });

  it("end clears the thread and disposes the runner", async () => {
    const { controller, fake } = makeController();
    const promise = controller.ask("问题");
    await Promise.resolve();
    controller.end();
    expect(fake.disposeCount).toBe(1);
    expect(controller.getState().turns).toEqual([]);
    expect(controller.getState().run).toBe("idle");
    fake.finish("complete", "迟到的回答");
    await promise;
  });

  it("retry rebuilds from completed turns and drops the incomplete answer", async () => {
    const makes: Array<{ initialMessages?: unknown[] }> = [];
    const runners: FakeRunner[] = [];
    const controller = new DetourController({
      owner: { sessionId: "session-1", instanceId: 1 },
      background: BACKGROUND,
      factory: (options) => {
        makes.push({ initialMessages: options.initialMessages });
        const fake = new FakeRunner();
        runners.push(fake);
        return fake;
      },
    });
    const first = controller.ask("问题一");
    await Promise.resolve();
    runners[0]?.finish("complete", "回答一");
    await first;

    const second = controller.ask("问题二");
    await Promise.resolve();
    runners[0]?.finish("error", "半段回答");
    await second;
    expect(controller.getState().turns.at(-1)?.status).toBe("error");

    const retry = controller.retry();
    await Promise.resolve();
    expect(makes).toHaveLength(2);
    expect(makes[1]?.initialMessages).toHaveLength(2);
    runners[1]?.finish("complete", "回答二");
    await retry;
    expect(controller.getState().turns.map((turn) => turn.question)).toEqual(["问题一", "问题二"]);
    expect(controller.getState().turns.at(-1)?.answer).toBe("回答二");
  });

  it("dispose releases the runner and stops emitting", async () => {
    const { controller, fake } = makeController();
    let notifications = 0;
    controller.onChange(() => notifications++);
    const promise = controller.ask("问题");
    await Promise.resolve();
    const before = notifications;
    controller.dispose();
    expect(fake.disposeCount).toBe(1);
    expect(controller.isDisposed).toBe(true);
    fake.finish("complete", "回答");
    await promise;
    expect(notifications).toBe(before);
  });
});
