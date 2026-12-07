import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HarsiHostClient } from "@harsi/core";
import { createHarsiHostClient, type HarsiHostClientOptions } from "@harsi/rsi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarsiTuiApp, VirtualTerminal, createDefaultHostStatus, stripTerminalSequences } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-shell-test-"));
  dirs.push(dir);
  const client = createHarsiHostClient({ piHome: dir, workspaceDir: dir } as HarsiHostClientOptions);
  return { dir, client };
}

describe("shell escape", () => {
  it("executes in the workspace, reports failures, blocks dangerous commands and caps output", async () => {
    const { dir, client } = setup();
    expect(await client.runShellEscape!("echo hello")).toMatchObject({ output: "hello\n", exitCode: 0 });
    expect(await client.runShellEscape!("pwd")).toMatchObject({ output: `${dir}\n`, exitCode: 0 });
    expect(await client.runShellEscape!("exit 7")).toMatchObject({ exitCode: 7 });
    expect(await client.runShellEscape!("rm -rf /")).toMatchObject({ exitCode: 126, blockedReason: expect.any(String) });
    const large = await client.runShellEscape!("yes x | head -c 40000");
    expect(Buffer.byteLength(large.output)).toBeLessThanOrEqual(32768);
    expect(large.truncated).toBe(true);
  });

  it("intercepts shell submissions and renders notices without submitting prompts", async () => {
    const { dir, client } = setup();
    const submitPrompt = vi.fn();
    const host = { ...client, submitPrompt } satisfies HarsiHostClient;
    const terminal = new VirtualTerminal({ columns: 120, rows: 32 });
    const app = new HarsiTuiApp({ piHome: dir, terminal, hostClient: host, watchConfig: false });
    for (const input of ["!echo hello", "!exit 7", "!", "!rm -rf /"]) await app.submitInput(input);
    const notices = app.getTranscript().getItems().filter((item) => item.kind === "system").map((item) => item.text).join("\n");
    expect(notices).toContain("hello");
    expect(notices).toContain("exit 7");
    expect(notices).toContain("Usage: !<command>");
    expect(notices).toContain("Blocked:");
    expect(submitPrompt).not.toHaveBeenCalled();
  });

  it("shows shell mode and executes on Enter in the virtual terminal", async () => {
    const { dir, client } = setup();
    const submitPrompt = vi.fn();
    const terminal = new VirtualTerminal({ columns: 120, rows: 32 });
    const watch = <T>(value: T) => ({ value, start() {}, stop: async () => ({ kind: "stopped" as const }), closed: Promise.resolve({ kind: "stopped" as const }) });
    const host: HarsiHostClient = { ...client, submitPrompt,
      watchStatus: () => watch(createDefaultHostStatus()),
      watchTaskGraph: () => watch({ nodes: [] }),
      watchConversation: (conversationId) => watch({ conversationId, entries: [], nestedTools: [] }),
    };
    const app = new HarsiTuiApp({ piHome: dir, terminal, hostClient: host, watchConfig: false });
    app.start();
    try {
      for (const char of "!echo hello") terminal.sendInput(char);
      expect(stripTerminalSequences(app.getEditorBar().render(120).join("\n"))).toContain("! shell");
      terminal.sendInput("\r");
      await vi.waitFor(() => expect(app.getTranscript().getItems().some((item) => item.kind === "system" && item.text.includes("hello"))).toBe(true));
      expect(submitPrompt).not.toHaveBeenCalled();
    } finally { app.stop(); }
  });
});
