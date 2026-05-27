/**
 * Detour panel: a custom TUI overlay showing the main task state, the
 * inherited background, the detour conversation, follow-up input and actions.
 */

import {
  Input,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ControllerState, DetourController } from "./controller.ts";

export type PanelAction = "close" | "insert" | "end";

export interface PanelOptions {
  controller: DetourController;
  tui: TUI;
  theme: { fg(color: string, text: string): string };
  done: (result: { action: PanelAction; text?: string } | undefined) => void;
  mainBusy: () => boolean;
  mainNeedsInput?: () => boolean;
  projectLabel: string;
}

export class DetourPanel implements Component, Focusable {
  private focusedState = false;
  private selectedTurnId: number | undefined;
  private input = new Input({ prompt: "", placeholder: "输入问题，Enter 发送" });
  private unsubscribe: () => void;
  private disposed = false;
  private status = "";

  constructor(private options: PanelOptions) {
    this.unsubscribe = options.controller.onChange(() => this.refresh());
    this.input.onSubmit = (value) => this.submit(value);
    // Restore the follow-up draft kept by the controller across close/reopen.
    const draft = options.controller.getState().draft;
    if (draft) this.input.setValue(draft);
  }

  /** Focusable: propagate focus so IME candidate windows follow the input. */
  get focused(): boolean {
    return this.focusedState;
  }

  set focused(value: boolean) {
    this.focusedState = value;
    this.input.focused = value;
  }

  private refresh(): void {
    if (!this.disposed) this.options.tui.requestRender();
  }

  invalidate(): void {
    this.input.invalidate();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
  }

  private submit(value: string): void {
    const text = value.trim();
    if (!text) return;
    this.input.setValue("");
    this.options.controller.setDraft("");
    this.status = "";
    void this.options.controller.ask(text);
    this.refresh();
  }

  private completedTurns(controller: DetourController) {
    return controller
      .getState()
      .turns.filter((turn) => turn.status === "complete" && turn.answer.trim());
  }

  private selectedAnswer(controller: DetourController): string | undefined {
    const completed = this.completedTurns(controller);
    if (completed.length === 0) return undefined;
    const selected = completed.find((turn) => turn.id === this.selectedTurnId) ?? completed[completed.length - 1];
    return selected?.answer;
  }

  /** Cycle the selected completed reply (the plan asks users to choose one). */
  private selectTurn(controller: DetourController, direction: 1 | -1): void {
    const completed = this.completedTurns(controller);
    if (completed.length === 0) return;
    const current = completed.findIndex((turn) => turn.id === this.selectedTurnId);
    const index = current === -1 ? completed.length - 1 : current;
    const nextIndex = (index + direction + completed.length) % completed.length;
    this.selectedTurnId = completed[nextIndex]?.id;
    this.refresh();
  }

  handleInput(data: string): void {
    const controller = this.options.controller;

    if (matchesKey(data, "escape")) {
      this.options.done({ action: "close" });
      return;
    }
    if (matchesKey(data, "ctrl+t")) {
      this.options.done({ action: "end" });
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
      controller.stop();
      this.refresh();
      return;
    }
    if (matchesKey(data, "ctrl+r")) {
      const answer = this.selectedAnswer(controller);
      if (answer) {
        this.options.done({ action: "insert", text: answer });
      } else {
        this.status = "还没有可带回的完整回答";
        this.refresh();
      }
      return;
    }
    if (matchesKey(data, "ctrl+y")) {
      void controller.retry();
      this.refresh();
      return;
    }
    if (matchesKey(data, "up")) {
      this.selectTurn(controller, -1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.selectTurn(controller, 1);
      return;
    }

    this.input.handleInput(data);
    this.options.controller.setDraft(this.input.getValue());
    if (this.status) this.status = "";
    this.refresh();
  }

  render(width: number): string[] {
    const { controller, theme } = this.options;
    const state: ControllerState = controller.getState();
    const lines: string[] = [];
    const compact = width < 60;
    const fg = (color: string, text: string) => theme.fg(color, text);

    const push = (text: string) => {
      for (const line of wrapTextWithAnsi(text, Math.max(10, width))) {
        lines.push(truncateToWidth(line, width));
      }
    };

    const mainLabel = this.options.mainBusy() ? fg("warning", "运行中") : fg("dim", "空闲");
    const runText =
      state.run === "generating"
        ? "生成中"
        : state.run === "tool"
          ? "只读查询中"
          : state.run === "stopping"
            ? "停止中"
            : state.turns.length > 0
              ? "已回答"
              : "待命";
    const detourLabel = fg(state.run === "idle" ? "success" : "accent", runText);

    if (compact) {
      push(`${fg("accent", "主线")} ${mainLabel}`);
      push(`${fg("accent", "支线")} ${detourLabel}`);
    } else {
      push(`${fg("accent", "主线")} ${mainLabel}    ${fg("accent", "支线")} ${detourLabel}`);
    }

    const scopeParts: string[] = [];
    if (state.background.lastRound) scopeParts.push("上一轮问答");
    if (state.background.currentInstruction) scopeParts.push("当前指令");
    if (scopeParts.length === 0) scopeParts.push("无");
    const inheritLine = `继承 ${scopeParts.join(" + ")}    项目 ${this.options.projectLabel}`;
    push(fg("dim", inheritLine));

    if (state.background.notes.length > 0) {
      push(fg("dim", `说明 ${state.background.notes.join("；")}`));
    }
    push(fg("dim", "只读片段会随问题发给模型服务"));

    push(fg("dim", "────────────────────────────────"));

    if (state.turns.length === 0) {
      push(fg("dim", "在下方输入问题，主线不会被中断。"));
    }
    const completedIds = state.turns
      .filter((turn) => turn.status === "complete" && turn.answer.trim())
      .map((turn) => turn.id);
    const activeTurnId =
      this.selectedTurnId !== undefined && completedIds.includes(this.selectedTurnId)
        ? this.selectedTurnId
        : completedIds[completedIds.length - 1];

    for (const turn of state.turns) {
      const selected = turn.id === activeTurnId;
      push(`${fg("accent", "问")} ${selected ? fg("accent", "▸ ") : ""}${turn.question}`);
      if (turn.toolLog.length > 0) {
        push(fg("dim", `只读 ${turn.toolLog.join(" → ")}`));
      }
      if (turn.answer) {
        push(`${fg("accent", "答")} ${selected ? "▸ " : ""}${turn.answer}`);
      } else if (turn.error) {
        push(fg("error", `答 ${turn.error}`));
      } else if (state.currentTurnId === turn.id) {
        const streaming = state.snapshot.streamingText;
        push(`${fg("accent", "答")} ${streaming || "…"}`);
        if (state.snapshot.toolLog.length > 0) {
          push(fg("dim", `只读 ${state.snapshot.toolLog.join(" → ")}`));
        }
      }
      if (turn.error && turn.answer) {
        push(fg("error", `错误 ${turn.error}`));
      }
    }

    if (state.error) {
      push(fg("error", `失败 ${state.error}`));
    }
    if (state.pendingQuestion) {
      push(fg("warning", `保留的追问 ${state.pendingQuestion}（发送中，不重复提交）`));
    }
    if (this.options.mainNeedsInput?.()) {
      push(fg("warning", "主线正在等待输入，按 Esc 返回处理"));
    }
    if (this.status) {
      push(fg("dim", this.status));
    }

    push(fg("dim", "────────────────────────────────"));
    const inputWidth = Math.max(10, width - 5);
    const [inputLine] = this.input.render(inputWidth);
    push(`${fg("accent", "追问")} ${inputLine ?? ""}`);
    push(fg("dim", "[返回主线 Esc] [↑↓ 选择回答] [编辑并带回 Ctrl+R] [重试 Ctrl+Y] [停止回答 Ctrl+S] [结束支线 Ctrl+T]"));

    const border = theme.fg("border", "─".repeat(Math.max(0, Math.min(width, 78))));
    return [border, ...lines, border].map((line) => truncateToWidth(line, width));
  }
}

