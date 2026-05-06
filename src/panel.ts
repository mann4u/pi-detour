/**
 * Detour panel: a custom TUI overlay showing the main task state, the
 * inherited background, the detour conversation, follow-up input and actions.
 */

import {
  decodePrintableKey,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ControllerState, DetourController } from "./controller.ts";

export type PanelAction = "close" | "insert" | "end";

export interface PanelOptions {
  controller: DetourController;
  tui: TUI;
  theme: { fg(color: string, text: string): string };
  keybindings: KeybindingsManager;
  done: (result: { action: PanelAction; text?: string } | undefined) => void;
  mainBusy: () => boolean;
  mainNeedsInput?: () => boolean;
  projectLabel: string;
}

class LineBuffer {
  private text = "";
  private cursor = 0;
  constructor(private maxLength = 400) {}
  get value(): string {
    return this.text;
  }
  set value(next: string) {
    this.text = next.slice(0, this.maxLength);
    this.cursor = this.text.length;
  }
  setText(next: string): void {
    this.value = next;
  }
  getText(): string {
    return this.text;
  }
  clear(): void {
    this.text = "";
    this.cursor = 0;
  }
  handleInput(data: string): boolean {
    if (matchesKey(data, "backspace")) {
      if (this.cursor > 0) {
        this.text = this.text.slice(0, this.cursor - 1) + this.text.slice(this.cursor);
        this.cursor--;
      }
      return true;
    }
    if (matchesKey(data, "delete")) {
      this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1);
      return true;
    }
    if (matchesKey(data, "left")) {
      this.cursor = Math.max(0, this.cursor - 1);
      return true;
    }
    if (matchesKey(data, "right")) {
      this.cursor = Math.min(this.text.length, this.cursor + 1);
      return true;
    }
    if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
      this.cursor = 0;
      return true;
    }
    if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
      this.cursor = this.text.length;
      return true;
    }
    return false;
  }
  insert(data: string): boolean {
    const printable = decodePrintableKey(data) ?? (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined);
    if (printable === undefined) return false;
    if (this.text.length >= this.maxLength) return true;
    this.text = this.text.slice(0, this.cursor) + printable + this.text.slice(this.cursor);
    this.cursor += printable.length;
    return true;
  }
  render(): string {
    return `${this.text.slice(0, this.cursor)}▏${this.text.slice(this.cursor)}`;
  }
}

export class DetourPanel implements Component, Focusable {
  focused = false;
  private input = new LineBuffer();
  private cachedLines: string[] | undefined;
  private cachedWidth: number | undefined;
  private unsubscribe: () => void;
  private disposed = false;
  private status = "";

  constructor(private options: PanelOptions) {
    this.unsubscribe = options.controller.onChange(() => this.refresh());
  }

  private refresh(): void {
    this.cachedLines = undefined;
    this.cachedWidth = undefined;
    if (!this.disposed) this.options.tui.requestRender();
  }

  invalidate(): void {
    this.cachedLines = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
  }

  private submit(): void {
    const text = this.input.value.trim();
    if (!text) return;
    this.input.clear();
    void this.options.controller.ask(text);
    this.refresh();
  }

  private selectedAnswer(controller: DetourController): string | undefined {
    const turns = controller.getState().turns;
    const completed = [...turns].reverse().find((turn) => turn.status === "complete" && turn.answer.trim());
    return completed?.answer;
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
    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      this.submit();
      return;
    }

    if (this.input.handleInput(data)) {
      this.refresh();
      return;
    }
    if (this.input.insert(data)) {
      this.refresh();
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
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
            : "已回答";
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

    push(fg("dim", "────────────────────────────────"));

    if (state.turns.length === 0) {
      push(fg("dim", "在下方输入问题，主线不会被中断。"));
    }
    for (const turn of state.turns) {
      push(`${fg("accent", "问")} ${turn.question}`);
      if (turn.toolLog.length > 0) {
        push(fg("dim", `只读 ${turn.toolLog.join(" → ")}`));
      }
      if (turn.answer) {
        push(`${fg("accent", "答")} ${turn.answer}`);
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
    push(`${fg("accent", "追问")} ${this.input.render()}`);
    push(fg("dim", "[返回主线 Esc] [编辑并带回 Ctrl+R] [停止回答 Ctrl+S] [结束支线 Ctrl+T]"));

    const border = theme.fg("border", "─".repeat(Math.max(0, Math.min(width, 78))));
    const boxed = [border, ...lines, border];
    this.cachedLines = boxed.map((line) => truncateToWidth(line, width));
    this.cachedWidth = width;
    return this.cachedLines;
  }
}

export { LineBuffer };
