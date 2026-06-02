/**
 * pi-detour extension entry.
 *
 * Registers the /detour command, the detour shortcut and the lifecycle
 * handlers that create and destroy the per-session detour controller.
 */

import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model, Api } from "@earendil-works/pi-ai";
import { DetourController, type DetourTurn } from "./controller.ts";
import { DetourRunner } from "./runner.ts";
import { DetourPanel, type PanelAction } from "./panel.ts";
import { InsertionGuard, insertConclusion, type ReturnUi } from "./return.ts";
import {
  backgroundExceedsCapacity,
  buildDetourSystemPrompt,
  extractBackground,
  trimBackgroundToInstruction,
  type Background,
} from "./context.ts";
import { createToolRuntime, createReadOnlyTools } from "./tools/query.ts";
import { resolveProjectScope, type ProjectScope } from "./tools/scope.ts";
import { DEFAULT_LIMITS } from "./types.ts";

const EXTENSION_INSTANCE_ID = Math.floor(Math.random() * 1_000_000) + 1;
const DEFAULT_SHORTCUT = "ctrl+shift+d";

/** Dialog titles owned by this extension; they must not count as the main line waiting. */
const DETOUR_DIALOG_TITLES = new Set([
  "编辑并带回主线（确认后只插入一次）",
  "确认插入以下结论？",
  "背景超出模型容量",
]);

function isMainLinePrompt(event: { kind?: string; title?: string }, controller: DetourController | undefined): boolean {
  // Our own panel is a custom component; other extensions' custom prompts still count.
  if (event.kind === "custom") return controller?.getState().viewOpen !== true;
  if (event.title && DETOUR_DIALOG_TITLES.has(event.title)) return false;
  return true;
}

interface ExtensionRuntime {
  controller: DetourController | undefined;
  ownerSessionId: string | undefined;
  scope: ProjectScope | undefined;
  scopeError: string | undefined;
  mainNeedsInput: boolean;
}

export default function detourExtension(pi: ExtensionAPI): void {
  const insertionGuard = new InsertionGuard();
  const runtime: ExtensionRuntime = {
    controller: undefined,
    ownerSessionId: undefined,
    scope: undefined,
    scopeError: undefined,
    mainNeedsInput: false,
  };

  const shortcut = (process.env.PI_DETOUR_SHORTCUT ?? DEFAULT_SHORTCUT) as never;

  function disposeController(): void {
    if (runtime.controller) {
      runtime.controller.dispose();
      runtime.controller = undefined;
    }
    runtime.ownerSessionId = undefined;
  }

  function ensureScope(ctx: ExtensionContext): void {
    if (runtime.scope || runtime.scopeError) return;
    const result = resolveProjectScope(ctx.cwd);
    if (result.ok) {
      runtime.scope = result.scope;
    } else {
      runtime.scopeError = result.reason;
    }
  }

  function buildBackground(ctx: ExtensionContext): Background {
    try {
      const projection = ctx.sessionManager.buildSessionProjection();
      return extractBackground(projection.messages);
    } catch {
      return { missingLastRound: true, notes: ["无法读取主线会话背景"] };
    }
  }

  async function ensureController(
    ctx: ExtensionCommandContext | ExtensionContext,
  ): Promise<DetourController | undefined> {
    const sessionId = ctx.sessionManager.getSessionId();
    if (runtime.controller && runtime.ownerSessionId === sessionId && !runtime.controller.isDisposed) {
      return runtime.controller;
    }
    disposeController();

    const model = ctx.model;
    if (!model) {
      ctx.ui.notify("pi-detour：当前没有可用的模型，无法开启支线", "error");
      return undefined;
    }
    ensureScope(ctx);
    let background = buildBackground(ctx);

    if (backgroundExceedsCapacity(background, model.contextWindow ?? 0)) {
      const keep = await ctx.ui.confirm("背景超出模型容量", "是否只保留当前指令继续？");
      if (!keep || !background.currentInstruction) {
        ctx.ui.notify("pi-detour：继承的背景超出模型容量，已取消", "warning");
        return undefined;
      }
      background = trimBackgroundToInstruction(background);
    }

    runtime.ownerSessionId = sessionId;
    const controller = new DetourController({
      owner: { sessionId, instanceId: EXTENSION_INSTANCE_ID },
      background,
      factory: ({ initialMessages }) => {
        const toolScope = runtime.scope;
        const toolRuntime = createToolRuntime(toolScope, DEFAULT_LIMITS);
        const tools = createReadOnlyTools(toolRuntime);
        return new DetourRunner({
          model,
          thinkingLevel: ctx.thinkingLevel,
          systemPrompt: buildDetourSystemPrompt(background, { projectRoot: toolScope?.root }),
          tools,
          streamFn: (targetModel: Model<Api>, context: unknown, options?: unknown) =>
            ctx.modelRegistry.streamSimple(targetModel, context as never, options as never),
          limits: DEFAULT_LIMITS,
          initialMessages,
        });
      },
    });
    runtime.controller = controller;
    return controller;
  }

  function selectedConclusion(controller: DetourController): string | undefined {
    const turns: DetourTurn[] = controller.getState().turns;
    return turns
      .slice()
      .reverse()
      .find((turn) => turn.status === "complete" && turn.answer.trim())
      ?.answer;
  }

  function makeReturnUi(ctx: ExtensionContext): ReturnUi {
    return {
      editor: (title, prefill) => ctx.ui.editor(title, prefill ?? ""),
      confirm: (title, message) => ctx.ui.confirm(title, message),
      pasteToEditor: (text) => ctx.ui.pasteToEditor(text),
      notify: (message, type) => ctx.ui.notify(message, type ?? "info"),
    };
  }

  function projectLabel(): string {
    if (!runtime.scope) return "未确认（文件工具已关闭）";
    return path.basename(runtime.scope.root) || "项目";
  }

  async function openPanel(ctx: ExtensionCommandContext | ExtensionContext, controller: DetourController): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("pi-detour 需要交互式终端（TUI）模式", "warning");
      return;
    }
    for (;;) {
      controller.openView();
      let result: { action: PanelAction; text?: string } | undefined;
      try {
        result = await ctx.ui.custom<{ action: PanelAction; text?: string } | undefined>(
          (tui, theme, _keybindings, done) => {
            const panel = new DetourPanel({
              controller,
              tui,
              theme,
              done,
              mainBusy: () => !ctx.isIdle(),
              mainNeedsInput: () => runtime.mainNeedsInput,
              projectLabel: projectLabel(),
            });
            return panel;
          },
          { overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "70%" } },
        );
      } finally {
        controller.closeView();
      }

      if (!result || result.action === "close") {
        if (controller.isGenerating) {
          ctx.ui.setStatus("pi-detour", "支线回答仍在生成，重新打开可继续查看");
        } else {
          ctx.ui.setStatus("pi-detour", undefined);
        }
        return;
      }

      if (result.action === "end") {
        controller.end();
        disposeController();
        ctx.ui.setStatus("pi-detour", undefined);
        return;
      }

      if (result.action === "insert") {
        const conclusion = result.text ?? selectedConclusion(controller) ?? "";
        const inserted = await insertConclusion({
          ui: makeReturnUi(ctx),
          conclusion,
          context: {
            expectedSessionId: controller.getState().owner.sessionId,
            expectedInstanceId: controller.getState().owner.instanceId,
            currentSessionId: () => ctx.sessionManager.getSessionId(),
            currentInstanceId: () => EXTENSION_INSTANCE_ID,
            editorReady: () => ctx.hasUI && ctx.mode === "tui",
          },
          guard: insertionGuard,
        });
        if (inserted.status === "inserted") {
          ctx.ui.setStatus("pi-detour", undefined);
          return;
        }
        if (inserted.status === "rejected" && (inserted.reason === "session-changed" || inserted.reason === "instance-changed")) {
          return;
        }
        // Cancelled or still in the same session: reopen the panel with the text kept.
        continue;
      }
    }
  }

  async function runDetour(ctx: ExtensionCommandContext | ExtensionContext, argument?: string): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("pi-detour 需要交互式终端（TUI）模式", "warning");
      return;
    }
    const controller = await ensureController(ctx);
    if (!controller) return;
    const initial = argument?.trim();
    if (initial) {
      void controller.ask(initial);
    }
    await openPanel(ctx, controller);
  }

  pi.registerCommand("detour", {
    description: "打开临时支线：主任务继续运行，支线可只读查项目",
    handler: async (args, ctx) => {
      await runDetour(ctx, args);
    },
  });

  pi.registerShortcut(shortcut, {
    description: "打开/恢复临时支线面板",
    handler: async (ctx) => {
      await runDetour(ctx);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    disposeController();
    runtime.mainNeedsInput = false;
    runtime.scope = undefined;
    runtime.scopeError = undefined;
    runtime.ownerSessionId = ctx.sessionManager.getSessionId();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    disposeController();
    runtime.mainNeedsInput = false;
    runtime.scope = undefined;
    runtime.scopeError = undefined;
    ctx.ui.setStatus("pi-detour", undefined);
  });

  pi.on("ui_prompt_start", async (event) => {
    if (isMainLinePrompt(event, runtime.controller)) runtime.mainNeedsInput = true;
  });

  pi.on("ui_prompt_end", async (event) => {
    if (isMainLinePrompt(event, runtime.controller)) runtime.mainNeedsInput = false;
  });

  pi.on("agent_settled", async () => {
    runtime.mainNeedsInput = false;
  });
}

