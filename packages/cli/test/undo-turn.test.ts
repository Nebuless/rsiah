import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, createFauxModels, createRegistry, fauxAssistantMessage, openSqliteHarness, type ConversationId } from "@harsi/core";
import { createHarsiHostClient } from "@harsi/rsi";
import { HarsiTuiApp, VirtualTerminal } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harsi-undo-"));
  const { models, faux } = createFauxModels();
  faux.setResponses([fauxAssistantMessage("First answer"), fauxAssistantMessage("Second answer")]);
  const { harness } = await openSqliteHarness(path.join(dir, "sessions.sqlite"), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  const model = faux.getModel();
  const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: model.provider, modelId: model.id }, cwd: dir } });
  harness.resume();
  const changed = vi.fn(async (_id: ConversationId) => {});
  const activeRoles = new Map<string, string>([[String(root.id), "developer"]]);
  const roles = {
    getActiveRole: vi.fn(async (id: ConversationId) => ({ name: activeRoles.get(String(id)) ?? "developer" })),
    setActiveRole: vi.fn(async (id: ConversationId, name: string) => {
      activeRoles.set(String(id), name);
      return { name };
    }),
  };
  const host = createHarsiHostClient({ harness, piHome: dir, workspaceDir: dir, activeConversationId: root.id, onActiveConversationChanged: changed, roles: roles as never, simStore: {} as never, canary: { isRsiPaused: () => false } as never, noSandbox: true });
  const terminal = new VirtualTerminal({ columns: 120, rows: 40 });
  const app = new HarsiTuiApp({ terminal, hostClient: host, conversationId: root.id, piHome: dir, watchConfig: false });
  app.start();
  cleanups.push(async () => { app.stop(); await harness.close(BACKGROUND_CONTEXT); await rm(dir, { recursive: true, force: true }); });
  const turn = async (text: string) => { const sub = await root.submit({ type: "input", content: text }, BACKGROUND_CONTEXT); await sub.wait(BACKGROUND_CONTEXT); await harness.waitForIdle(BACKGROUND_CONTEXT); app.updateConversation({ conversationId: root.id, entries: [], nestedTools: [], isWorking: false }); };
  return { root, harness, host, app, terminal, changed, turn, roles, activeRoles };
}

describe("/undo", () => {
  it("forks before the last turn, preserves active role, and restores its prompt", async () => {
    const { root, harness, app, terminal, changed, turn, activeRoles } = await fixture();
    activeRoles.set(String(root.id), "reviewer");
    await turn("first prompt");
    const before = await root.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    await turn("second prompt");
    const result = await app.submitInput("/undo");
    expect(result.message).toBe("Rewound last turn — prompt restored to composer.");
    const forkId = changed.mock.lastCall![0];
    expect(forkId).not.toBe(root.id);
    expect(activeRoles.get(String(forkId))).toBe("reviewer");
    const fork = await harness.conversation(forkId, BACKGROUND_CONTEXT);
    const entries = await fork!.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    expect(entries.items.map((entry) => entry.model)).toEqual(before.items.map((entry) => entry.model));
    expect(app.getEditorBar().getText()).toBe("second prompt");
    expect(terminal.getVisibleText()).toContain("Rewound last turn");
  }, 30000);

  it("creates an empty session for the first turn", async () => {
    const { root, harness, app, changed, turn } = await fixture();
    await turn("first prompt");
    const result = await app.submitInput("/undo");
    expect(result.message).toBe("Rewound last turn — prompt restored to composer.");
    const forkId = changed.mock.lastCall![0];
    expect(forkId).not.toBe(root.id);
    const fork = await harness.conversation(forkId, BACKGROUND_CONTEXT);
    expect((await fork!.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)).items.flatMap((e) => e.model ?? [])).toHaveLength(0);
    expect(app.getEditorBar().getText()).toBe("first prompt");
  }, 30000);

  it("reports an empty session and refuses during a turn", async () => {
    const { root, host, app, terminal } = await fixture();
    expect(await host.undoLastTurn!()).toBeNull();
    await app.submitInput("/undo");
    expect(terminal.getVisibleText()).toContain("Nothing to undo in this session.");
    app.updateConversation({ conversationId: root.id, entries: [], nestedTools: [], isWorking: true });
    const undo = vi.spyOn(host, "undoLastTurn");
    await app.submitInput("/undo");
    expect(undo).not.toHaveBeenCalled();
    expect(terminal.getVisibleText()).toContain("Wait for the active turn to finish");
  }, 30000);
});
