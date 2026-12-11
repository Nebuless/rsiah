import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConversationId } from "@harsi/core";
import { HarsiTuiApp } from "../src/app.js";
import {
  buildLegacyHerdrSocketPayload,
  formatCompactStatusMessage,
  formatHerdrWindowTitle,
  formatOsc7501,
  isProgramStatusDisabled,
  parseOsc7501,
  reportLegacyHerdrSocket,
} from "../src/herdr/status.js";
import type { ProgramStatus, Terminal } from "../src/tui-adapter.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

class RecordingTerminal implements Terminal {
  columns = 100;
  rows = 30;
  kittyProtocolActive = false;
  readonly statuses: ProgramStatus[] = [];
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(status: ProgramStatus): void {
    this.statuses.push(status);
  }
}

describe("Herdr OSC 7501 Program Status Protocol", () => {
  it("encodes and decodes OSC 7501 sequences with base64 msg, kind, id, and progress", () => {
    const seq = formatOsc7501({
      state: "blocked",
      kind: "permission",
      app: "harsi",
      id: "subagent-1",
      progress: 42,
      message: "Approve Tier 2 edit?",
    });
    expect(seq).toContain("\x1b]7501;state=blocked:kind=permission:app=harsi:id=subagent-1:progress=42:msg=");
    expect(seq.endsWith("\x1b\\")).toBe(true);
    expect(parseOsc7501(seq)).toEqual({
      state: "blocked",
      kind: "permission",
      app: "harsi",
      id: "subagent-1",
      progress: 42,
      message: "Approve Tier 2 edit?",
    });
    expect(formatOsc7501({ state: "clear" })).toBe("\x1b]7501;state=clear\x1b\\");
  });

  it("honors HARSI_DISABLE_PROGRAM_STATUS and TERM=dumb opt-outs", () => {
    expect(isProgramStatusDisabled({ HARSI_DISABLE_PROGRAM_STATUS: "1" })).toBe(true);
    expect(isProgramStatusDisabled({ HARSI_DISABLE_PROGRAM_STATUS: "TRUE" })).toBe(true);
    expect(isProgramStatusDisabled({ TERM: "dumb" })).toBe(true);
    expect(isProgramStatusDisabled({ TERM: "xterm-256color" })).toBe(false);
  });

  it("formats compact Herdr App metadata messages and window titles", () => {
    const msg = formatCompactStatusMessage({
      role: "developer",
      model: "openai/gpt-5.4",
      contextTokens: 12400,
      usageUsd: 0.042,
    });
    expect(msg).toBe("developer · openai/gpt-5.4 · 12.4k tok · $0.042");
    expect(formatHerdrWindowTitle({ state: "working", message: "building" })).toBe("⠋ harsi · building");
    expect(formatHerdrWindowTitle({ state: "blocked", message: "Approve?" })).toBe("⚠ harsi · Approve?");
  });

  it("delivers legacy Herdr TUI pane.report_agent payloads over HERDR_SOCKET", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "harsi-herdr-sock-"));
    tempDirs.push(tmp);
    const sockPath = path.join(tmp, "herdr.sock");
    const received: string[] = [];

    const server = net.createServer((conn) => {
      conn.on("data", (chunk) => received.push(chunk.toString("utf8")));
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const ok = await reportLegacyHerdrSocket(
        { state: "blocked", app: "harsi", kind: "permission", message: "Approve deploy" },
        { HERDR_SOCKET: sockPath, HERDR_PANE_ID: "pane-7" },
      );
      expect(ok).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      const parsed = JSON.parse(received.join("").trim()) as { method: string; params: Record<string, unknown> };
      expect(parsed.method).toBe("pane.report_agent");
      expect(parsed.params).toEqual({
        pane_id: "pane-7",
        agent: "harsi",
        state: "blocked",
        kind: "permission",
        label: "Approve deploy",
      });
      expect(
        buildLegacyHerdrSocketPayload("pane-7", { state: "error", message: "boom" }).params,
      ).toMatchObject({ state: "idle", label: "boom" });
    } finally {
      server.close();
    }
  });

  it("emits done and error states from HarsiTuiApp lifecycle transitions", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "harsi-tui-herdr-"));
    tempDirs.push(tmp);
    const term = new RecordingTerminal();
    const app = new HarsiTuiApp({ piHome: tmp, workspaceRoot: tmp, terminal: term, watchConfig: false });

    app.start();
    app.updateConversation({ conversationId: 1 as ConversationId, entries: [], isWorking: true, nestedTools: [] });
    expect(term.statuses.at(-1)?.state).toBe("working");

    app.updateConversation({ conversationId: 1 as ConversationId, entries: [{ id: 1 as never }], isWorking: false, nestedTools: [] });
    expect(term.statuses.at(-1)?.state).toBe("done");

    app.updateConversation({
      conversationId: 1 as ConversationId,
      entries: [],
      isWorking: false,
      turnError: "Provider timeout\nstack trace",
      nestedTools: [],
    });
    expect(term.statuses.at(-1)).toMatchObject({ state: "error", message: "Provider timeout" });
    app.stop();
  });
});
