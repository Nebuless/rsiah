import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, ConversationId, EntryId, HostConversationUpdate } from "@harsi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarsiTuiApp, VirtualTerminal } from "../src/index.js";
import { buildCommandPaletteItems } from "../src/overlays/command-palette.js";
import { copyToClipboard, extractLatestAssistantText, formatTranscriptMarkdown, resolveExportPath } from "../src/utils/export-and-copy.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-export-")); dirs.push(dir); return dir; };
const assistant: AssistantMessage = {
  role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "test", timestamp: 1, stopReason: "stop",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  content: [{ type: "thinking", thinking: "**Consider the result**" }, { type: "toolCall", id: "call", name: "repl_exec", arguments: { code: "print(1)" } }, { type: "text", text: "Hello ☃" }],
};
const conversation: HostConversationUpdate = { conversationId: 1 as ConversationId, nestedTools: [], entries: [
  { id: 1 as EntryId, message: { role: "user", content: "Question?", timestamp: 1 } },
  { id: 2 as EntryId, message: assistant },
] };

describe("copy and export", () => {
  it("writes OSC 52 and tries native helpers until one succeeds", () => {
    const terminal = { write: vi.fn() };
    const runner = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    copyToClipboard("Hello ☃", terminal, { runner, platform: "linux" });
    expect(terminal.write).toHaveBeenCalledWith(`\x1b]52;c;${Buffer.from("Hello ☃").toString("base64")}\x07`);
    expect(runner).toHaveBeenNthCalledWith(2, "xclip", ["-selection", "clipboard"], "Hello ☃");
    expect(extractLatestAssistantText([])).toBeUndefined();
    expect(extractLatestAssistantText(conversation.entries)).toBe("Hello ☃");
  });
  it("formats messages, thinking and REPL, and resolves paths", () => {
    const dir = tempDir();
    const markdown = formatTranscriptMarkdown(conversation.entries, { workspace: dir, model: "test", role: "coder", timestamp: new Date(0) });
    expect(markdown).toContain("Question?");
    expect(markdown).toContain("Hello ☃");
    expect(markdown).toContain("Thinking: Consider the result");
    expect(markdown).toContain("REPL step:");
    expect(resolveExportPath(undefined, dir)).toMatch(/harsi-session-\d{8}-\d{6}\.md$/);
    expect(resolveExportPath("nested/session.md", dir)).toBe(path.join(dir, "nested/session.md"));
    expect(buildCommandPaletteItems({}).map((item) => item.label)).toEqual(expect.arrayContaining(["/copy", "/export"]));
  });
  it("executes commands via virtual terminal and displays notices", async () => {
    const dir = tempDir();
    const terminal = new VirtualTerminal({ columns: 120, rows: 32 });
    const app = new HarsiTuiApp({ piHome: dir, workspaceRoot: dir, terminal, watchConfig: false, initialConversation: conversation });
    app.start();
    try {
      terminal.clearOutput();
      for (const char of "/copy") terminal.sendInput(char);
      terminal.sendInput("\r");
      await vi.waitFor(() => expect(terminal.getOutput()).toContain(`\x1b]52;c;${Buffer.from("Hello ☃").toString("base64")}\x07`));
      await app.submitInput('/export "nested/session.md"');
      expect(readFileSync(path.join(dir, "nested/session.md"), "utf8")).toContain("Hello ☃");
      expect(app.getTranscript().getItems().some((item) => item.kind === "system" && item.text.includes("Exported transcript (2 entries)"))).toBe(true);
    } finally { app.stop(); }
    const empty = new HarsiTuiApp({ piHome: dir, workspaceRoot: dir, terminal: new VirtualTerminal(), watchConfig: false });
    expect((await empty.submitInput("/copy")).message).toBe("No assistant reply to copy yet.");
  });
});
