import type {
  ConversationId,
  EntryId,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  Message,
  WatchEnd,
  WatchHandle,
} from "@harsi/core";
import { describe, expect, it, vi } from "vitest";
import { parseInteractiveCliArgs, runCli } from "../src/main.js";

function makeStubWatch<T>(value: T): WatchHandle<T> {
  return {
    value,
    closed: Promise.resolve<WatchEnd>({ kind: "stopped" }),
    start() {},
    async stop() {
      return { kind: "stopped" };
    },
  };
}

describe("CLI argument parsing & headless --print mode", () => {
  it("parses interactive flags (--model, --role, --pi-home, --workspace, --no-sandbox, --prompt, --print)", () => {
    const parsed = parseInteractiveCliArgs([
      "--model",
      "custom.crtxi-1/gpt-6.2-sol",
      "--role",
      "architect",
      "--pi-home",
      "/tmp/custom-pi",
      "--workspace",
      "/tmp/ws",
      "--no-sandbox",
      "--prompt",
      "Summarize repo",
      "--print",
    ]);

    expect(parsed).toEqual({
      ok: true,
      help: false,
      options: {
        model: "custom.crtxi-1/gpt-6.2-sol",
        role: "architect",
        piHome: "/tmp/custom-pi",
        workspaceDir: "/tmp/ws",
        noSandbox: true,
        resume: false,
        prompt: "Summarize repo",
        print: true,
      },
    });
  });

  it("supports equals-style flags and rejects unknown flags cleanly", () => {
    const eqParsed = parseInteractiveCliArgs([
      "--model=custom.crtxi-1/hf:thinkingmachines/Inkling-2-Mini",
      "--role=coder",
      "--workspace=/tmp/w2",
    ]);
    expect(eqParsed).toEqual({
      ok: true,
      help: false,
      options: {
        model: "custom.crtxi-1/hf:thinkingmachines/Inkling-2-Mini",
        role: "coder",
        workspaceDir: "/tmp/w2",
        noSandbox: false,
        resume: false,
        print: false,
      },
    });

    const bad = parseInteractiveCliArgs(["--unknown-flag"]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.stderr).toContain("--unknown-flag");
    }
  });

  it("documents interactive flags alongside doctor and replay in --help", async () => {
    const res = await runCli(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("--model <id>");
    expect(res.stdout).toContain("--role <name>");
    expect(res.stdout).toContain("--no-sandbox");
    expect(res.stdout).toContain("--prompt <text>");
    expect(res.stdout).toContain("--print");
    expect(res.stdout).toContain("doctor [--fix]");
    expect(res.stdout).toContain("replay <convId> --from <entryId>");
  });

  it("runs --prompt --print headlessly using bootRuntime and disposes cleanly", async () => {
    const dispose = vi.fn(async () => {});
    let watchCb: ((update: HostConversationUpdate) => void) | undefined;

    const fakeHostClient: HarsiHostClient = {
      watchConversation: (_id, onUpdate) => {
        watchCb = onUpdate;
        onUpdate({
          conversationId: 1 as ConversationId,
          entries: [],
          nestedTools: [],
        });
        return makeStubWatch({
          conversationId: 1 as ConversationId,
          entries: [],
          nestedTools: [],
        });
      },
      watchTaskGraph: () => makeStubWatch({ nodes: [] }),
      watchStatus: () => makeStubWatch({} as HostStatusSnapshot),
      submitPrompt: async () => {
        const replyMsg: Message = {
          role: "assistant",
          content: [{ type: "text", text: "Headless reply: 42" }],
          api: "openai-completions",
          provider: "mock",
          model: "mock-model",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        watchCb?.({
          conversationId: 1 as ConversationId,
          entries: [
            {
              id: 2 as EntryId,
              message: replyMsg,
            },
          ],
          nestedTools: [],
        });
      },
      switchModel: async () => {},
      switchRole: async () => {},
      resolveCheckpoint: async () => {},
      steerSubagent: async () => {},
      stopSubagent: async () => {},
      retrySubagent: async () => {},
      getHarnessDiff: async () => "",
      undoLastHarnessEdit: async () => {},
      setRsiPaused: async () => {},
      previewContext: async (id) => ({
        conversationId: id,
        sections: [],
        cacheBoundarySectionIndex: 0,
        totalTokens: 0,
      }),
      listSimRecords: async () => [],
      getAutocompleteIndex: async () => ({
        commands: [],
        workflows: [],
        skills: [],
        roles: [],
        workspaceFiles: [],
        engramTopics: [],
      }),
      manageCustomProviders: async () => ({}),
      manageSkills: async () => ({}),
      runOAuthLogin: async () => {},
    };

    const res = await runCli(
      ["--prompt", "Compute 21*2", "--print", "--no-sandbox"],
      {
        bootRuntime: async () => ({
          piHome: "/tmp/pi",
          workspaceDir: "/tmp/ws",
          sessionDbPath: "/tmp/pi/sessions/test.sqlite",
          conversationId: 1 as ConversationId,
          hostClient: fakeHostClient,
          dispose,
        }),
      },
    );

    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("Headless reply: 42");
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("defaults to fresh sessions and parses -r / --resume / --continue", () => {
    const fresh = parseInteractiveCliArgs([]);
    expect(fresh.ok).toBe(true);
    if (fresh.ok) {
      expect(fresh.options.resume).toBe(false);
    }

    for (const flag of ["-r", "--resume", "--continue"]) {
      const resumed = parseInteractiveCliArgs([flag]);
      expect(resumed.ok).toBe(true);
      if (resumed.ok) {
        expect(resumed.options.resume).toBe(true);
      }
    }
  });
});
