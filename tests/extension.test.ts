import { describe, expect, it } from "vitest";
import detourExtension from "../src/index.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

class FakePi {
  commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
  shortcuts = new Map<string, { description?: string; handler: (ctx: unknown) => Promise<void> }>();
  handlers = new Map<string, Handler[]>();

  registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) {
    this.commands.set(name, options);
  }

  registerShortcut(shortcut: string, options: { description?: string; handler: (ctx: unknown) => Promise<void> }) {
    this.shortcuts.set(shortcut, options);
  }

  on(event: string, handler: Handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => {};
  }
}

describe("extension entry", () => {
  it("registers the /detour command and the shortcut", () => {
    const pi = new FakePi();
    detourExtension(pi as never);
    expect(pi.commands.has("detour")).toBe(true);
    expect(pi.shortcuts.size).toBe(1);
    const [shortcut] = [...pi.shortcuts.keys()];
    expect(shortcut).toBe("ctrl+shift+d");
  });

  it("subscribes to session lifecycle and settled events", () => {
    const pi = new FakePi();
    detourExtension(pi as never);
    for (const event of ["session_start", "session_shutdown", "agent_settled", "ui_prompt_start", "ui_prompt_end"]) {
      expect(pi.handlers.get(event)?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("notifies instead of opening in non-interactive mode", async () => {
    const pi = new FakePi();
    detourExtension(pi as never);
    const notices: string[] = [];
    const ctx = {
      mode: "print",
      hasUI: false,
      cwd: process.cwd(),
      model: undefined,
      ui: { notify: (message: string) => notices.push(message) },
      sessionManager: { getSessionId: () => "session-1" },
    };
    await pi.commands.get("detour")?.handler("", ctx);
    expect(notices.some((notice) => notice.includes("交互式终端"))).toBe(true);
  });

  it("clears the runtime on session_shutdown without throwing", async () => {
    const pi = new FakePi();
    detourExtension(pi as never);
    const shutdown = pi.handlers.get("session_shutdown") ?? [];
    expect(shutdown.length).toBeGreaterThan(0);
    const ctx = { mode: "tui", hasUI: true, ui: { setStatus: () => {}, notify: () => {} } };
    for (const handler of shutdown) await handler({}, ctx);
    // Shutdown is idempotent: disposing an already-disposed runtime does not throw.
    for (const handler of shutdown) await handler({}, ctx);
  });
});
