import { describe, expect, it } from "vitest";
import { createHarsiHostClient } from "../src/host-client-impl.js";
import type { HostTaskGraphSnapshot } from "@harsi/core";

describe("createHarsiHostClient.watchTaskGraph production adapter", () => {
  it("resolves failed refine tasks via harness.getTask() and disambiguates duplicate checkpoint names by workflow taskId", async () => {
    let watchCallback:
      | ((call: { kind: string; value: { tasks: Record<string, unknown> } }, ctx: unknown) => Promise<void>)
      | undefined;

    const fakeHarness = {
      watchTaskGraph: () => ({
        start: (cb: typeof watchCallback) => {
          watchCallback = cb;
        },
        stop: () => {},
      }),
      getTask: async (id: number) => {
        if (id === 101) {
          return {
            id: 101,
            kind: "harsi.rsi.refine_plan",
            state: {
              status: "terminal",
              outcome: { status: "failed", error: "model timeout" },
            },
          };
        }
        if (id === 102) {
          return {
            id: 102,
            kind: "harsi.rsi.refine_plan",
            state: {
              status: "terminal",
              outcome: {
                status: "completed",
                value: { applied: true, overlayKey: "note-abc" },
              },
            },
          };
        }
        return undefined;
      },
    };

    const fakeJournal = {
      listRuns: () => [
        {
          runId: "run-old",
          workflowName: "wf-a",
          parentConvId: "1",
          status: "completed",
          inputJson: null,
          resultJson: null,
          errorJson: null,
          costUsd: 0,
          tokensUsed: 0,
          taskId: "200",
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          runId: "run-live",
          workflowName: "wf-b",
          parentConvId: "1",
          status: "waiting_checkpoint",
          inputJson: null,
          resultJson: null,
          errorJson: null,
          costUsd: 0,
          tokensUsed: 0,
          taskId: "201",
          createdAt: 2000,
          updatedAt: 2000,
        },
        {
          runId: "run-newer-competing",
          workflowName: "wf-c",
          parentConvId: "1",
          status: "waiting_checkpoint",
          inputJson: null,
          resultJson: null,
          errorJson: null,
          costUsd: 0,
          tokensUsed: 0,
          taskId: "202",
          createdAt: 5000,
          updatedAt: 5000,
        },
      ],
      listSteps: (runId: string) => [
        {
          runId,
          stepKey: "checkpoint:approve-tier2",
          kind: "checkpoint",
          status: runId === "run-old" ? "completed" : "running",
          inputDigest: "d",
          outputJson: null,
          childConvId: null,
          costUsd: 0,
          tokensUsed: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    };

    const client = createHarsiHostClient({
      harness: fakeHarness as never,
      piHome: "/tmp/harsi-test-nonexistent",
      workspaceDir: "/tmp/harsi-test-nonexistent",
      workflows: { journal: fakeJournal } as never,
      simStore: {} as never,
      canary: {} as never,
    });

    const snapshots: HostTaskGraphSnapshot[] = [];
    const sub = client.watchTaskGraph((snap) => snapshots.push(snap));
    await new Promise((r) => setTimeout(r, 10));

    expect(watchCallback).toBeDefined();

    // 1. Both refine tasks running + checkpoint task 201 waiting on duplicate checkpoint name
    await watchCallback!(
      {
        kind: "value",
        value: {
          tasks: {
            "101": { id: 101, kind: "harsi.rsi.refine_plan", state: { status: "running" } },
            "102": { id: 102, kind: "harsi.rsi.refine_plan", state: { status: "running" } },
            "201": {
              id: 201,
              kind: "harsi.workflow.run",
              state: {
                status: "sleeping",
                signals: [{ signal: "harsi.workflow.checkpoint_decision", key: "approve-tier2" }],
              },
            },
          },
        },
      },
      {},
    );

    await new Promise((r) => setTimeout(r, 10));
    const cpNode = snapshots.at(-1)?.nodes.find((n) => n.kind === "checkpoint");
    expect(cpNode).toBeDefined();
    expect(cpNode?.metadata?.runId).toBe("run-live");
    expect(cpNode?.metadata?.stepKey).toBe("checkpoint:approve-tier2");

    // 2. Both refine tasks disappear from live graph -> host queries harness.getTask()
    await watchCallback!(
      {
        kind: "value",
        value: {
          tasks: {
            "201": {
              id: 201,
              kind: "harsi.workflow.run",
              state: {
                status: "sleeping",
                signals: [{ signal: "harsi.workflow.checkpoint_decision", key: "approve-tier2" }],
              },
            },
          },
        },
      },
      {},
    );

    await new Promise((r) => setTimeout(r, 10));
    const lastNodes = snapshots.at(-1)?.nodes ?? [];
    const failedRefine = lastNodes.find((n) => n.id === "101");
    expect(failedRefine?.status).toBe("failed");
    expect(failedRefine?.metadata?.error).toBe("model timeout");

    const okRefine = lastNodes.find((n) => n.id === "102");
    expect(okRefine?.status).toBe("completed");
    expect(okRefine?.metadata?.applied).toBe(true);
    expect(okRefine?.metadata?.overlayKey).toBe("note-abc");

    sub.stop();
  });

  it("merges managed workflows subagents into watchTaskGraph and updates live via subscribeSubagents", async () => {
    let subagentListener: (() => void) | undefined;
    const managedSubagents = [
      {
        agentId: "sub_1",
        convId: 77,
        role: "scout",
        model: "custom.crtxi-1/gpt-6.2-sol",
        prompt: "Inspect authentication middleware",
        workspace: "/tmp/harsi-test-nonexistent",
        status: "running" as const,
        createdAt: Date.now() - 1500,
        updatedAt: Date.now() - 1500,
      },
    ];
    const steeredMessages: Array<{ convId: number; input: unknown }> = [];
    const fakeHarness = {
      root: () => ({ id: 1, submit: async () => ({ id: 1, wait: async () => ({}), abort: async () => "aborted" }) }),
      conversation: async (id: number) => ({
        id,
        submit: async (input: unknown) => {
          steeredMessages.push({ convId: id, input });
          return { id: 9, wait: async () => ({}), abort: async () => "aborted" };
        },
        abort: async () => {},
      }),
      getTask: async () => undefined,
      watchTaskGraph: async () => ({
        start: (cb: (call: unknown, meta: unknown) => void) => {
          void cb(
            {
              kind: "value",
              value: {
                tasks: {
                  "2690": { id: 2690, kind: "pi.generation", state: { status: "running" } },
                  "2691": { id: 2691, kind: "harsi.repl.auto_compact_check", state: { status: "running" } },
                },
              },
            },
            {},
          );
        },
        stop: async () => {},
      }),
    };
    const fakeWorkflows = {
      journal: { listRuns: () => [], listSteps: () => [] },
      listSubagents: () => [...managedSubagents],
      getSubagent: (id: string) => managedSubagents.find((s) => s.agentId === id),
      subscribeSubagents: (fn: () => void) => {
        subagentListener = fn;
        return () => {
          subagentListener = undefined;
        };
      },
    };

    const client = createHarsiHostClient({
      harness: fakeHarness as never,
      piHome: "/tmp/harsi-test-nonexistent",
      workspaceDir: "/tmp/harsi-test-nonexistent",
      workflows: fakeWorkflows as never,
      simStore: {} as never,
      canary: {} as never,
    });

    const snapshots: HostTaskGraphSnapshot[] = [];
    const sub = client.watchTaskGraph((snap) => snapshots.push(snap));
    await new Promise((r) => setTimeout(r, 15));

    // Internal pi.generation / harsi.repl.* tasks must NOT leak into the task graph or subagents list
    expect(snapshots.at(-1)?.nodes.find((n) => n.id === "2690")).toBeUndefined();
    expect(snapshots.at(-1)?.nodes.find((n) => n.id === "2691")).toBeUndefined();

    const initialSub = snapshots.at(-1)?.nodes.find((n) => n.id === "sub_1");
    expect(initialSub).toBeDefined();
    expect(initialSub?.kind).toBe("subagent");
    expect(initialSub?.metadata?.role).toBe("scout");
    expect(initialSub?.metadata?.model).toBe("custom.crtxi-1/gpt-6.2-sol");
    expect(initialSub?.status).toBe("running");

    // Live transition via subscribeSubagents
    managedSubagents.push({
      agentId: "sub_2",
      convId: 78,
      role: "reviewer",
      model: "custom.crtxi-1/gpt-6.2-sol",
      prompt: "Audit SQLite queries",
      workspace: "/tmp/harsi-test-nonexistent",
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    subagentListener?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(snapshots.at(-1)?.nodes.filter((n) => n.kind === "subagent")).toHaveLength(2);

    // Steering sub_1 resolves to conversationId 77 with whenBusy: "steer"
    await client.steerSubagent("sub_1", "also check CORS");
    expect(steeredMessages).toEqual([
      {
        convId: 77,
        input: {
          type: "input",
          content: [{ type: "text", text: "also check CORS" }],
          whenBusy: "steer",
        },
      },
    ]);

    sub.stop();
  });
});
