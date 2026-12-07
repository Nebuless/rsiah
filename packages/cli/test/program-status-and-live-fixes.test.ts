import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HarsiTuiApp } from "../src/app.js";
import type { ProgramStatus, Terminal } from "../src/tui-adapter.js";
import type { ConversationId } from "@harsi/core";

class StatusRecordingTerminal implements Terminal {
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

describe("HarsiTuiApp OSC 7501 ProgramStatus integration", () => {
  it("reports idle -> working -> blocked -> idle -> clear transitions", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "harsi-osc7501-"));
    try {
      const term = new StatusRecordingTerminal();
      const app = new HarsiTuiApp({
        piHome: tmp,
        workspaceRoot: tmp,
        terminal: term,
        watchConfig: false,
      });

      app.start();
      expect(term.statuses.at(-1)?.state).toBe("idle");
      expect(term.statuses.at(-1)?.app).toBe("harsi");

      app.updateConversation({
        conversationId: 1 as ConversationId,
        entries: [],
        isWorking: true,
        nestedTools: [],
      });
      expect(term.statuses.at(-1)?.state).toBe("working");

      app.updateTaskGraph({
        nodes: [
          {
            id: "cp-1",
            kind: "checkpoint",
            label: "Approve Tier 2 edit",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
          },
        ],
      });
      expect(term.statuses.at(-1)?.state).toBe("blocked");
      expect(term.statuses.at(-1)?.kind).toBe("permission");

      app.updateTaskGraph({ nodes: [] });
      app.updateConversation({
        conversationId: 1 as ConversationId,
        entries: [],
        isWorking: false,
        nestedTools: [],
      });
      expect(term.statuses.at(-1)?.state).toBe("idle");

      app.stop();
      expect(term.statuses.at(-1)?.state).toBe("clear");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
