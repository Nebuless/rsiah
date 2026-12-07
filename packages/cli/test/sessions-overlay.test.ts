import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_THEMES, HarsiTuiApp, VirtualTerminal, bootLiveHarsiHost, compileTheme } from "../src/index.js";
import { SessionsOverlay } from "../src/overlays/sessions-overlay.js";
import type { ConversationId } from "@harsi/core";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("sessions", () => {
  it("filters sessions and selects with the keyboard", async () => {
    const select = vi.fn(async () => {});
    const overlay = new SessionsOverlay({
      theme: compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor"),
      list: async () => [
        { id: 1 as ConversationId, active: true, messageCount: 3, preview: "alpha project" },
        { id: 2 as ConversationId, active: false, messageCount: 5, preview: "beta report" },
      ], onSelect: select, onClose: vi.fn(), onInvalidate: vi.fn(),
    });
    await overlay.refresh();
    expect(overlay.render(80).join("\n")).toContain("●");
    overlay.handleInput("btr");
    expect(overlay.getFilteredSessions().map((s) => s.id)).toEqual([2]);
    overlay.handleInput("\r");
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }));
  });

  it("creates, switches, resubscribes and resumes a real session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "harsi-sessions-"));
    dirs.push(root);
    const workspaceDir = path.join(root, "workspace");
    await mkdir(workspaceDir);
    const options = { piHome: path.join(root, "home"), workspaceDir, noSandbox: true, autoInstallVenv: false };
    const runtime = await bootLiveHarsiHost(options);
    const terminal = new VirtualTerminal({ columns: 100, rows: 40 });
    const app = new HarsiTuiApp({ terminal, hostClient: runtime.hostClient, conversationId: runtime.conversationId, piHome: options.piHome, watchConfig: false });
    app.start();
    let second: ConversationId;
    try {
      expect((await app.submitInput("/new")).ok).toBe(true);
      const sessions = await runtime.hostClient.listSessions!();
      second = sessions.find((s) => s.active)!.id;
      expect(second).not.toBe(runtime.conversationId);
      expect(sessions.map((s) => s.id)).toContain(runtime.conversationId);
      expect(terminal.getVisibleText()).toContain(`Switched to session ${second}`);
      await app.submitInput("/sessions");
      await vi.waitFor(() => expect(terminal.getVisibleText()).toContain(`${runtime.conversationId} · 0 messages`));
      terminal.sendInput(String(runtime.conversationId));
      terminal.sendInput("\r");
      await vi.waitFor(() => expect(terminal.getVisibleText()).toContain(`Switched to session ${runtime.conversationId}`));
    } finally { app.stop(); await runtime.dispose(); }
    const resumed = await bootLiveHarsiHost({ ...options, resume: true });
    try { expect(resumed.conversationId).toBe(runtime.conversationId); }
    finally { await resumed.dispose(); }
  }, 30000);
});
