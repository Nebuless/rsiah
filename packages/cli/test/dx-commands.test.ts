import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadHarnessManifest,
  type ConversationId,
  type HarsiHostClient,
  type HostConversationUpdate,
} from "@harsi/core";
import { runCli, runDoctor } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harsi-dx-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Agent Harness DX commands", () => {
  it("reports provider_auth readiness in harsi doctor and harsi auth status", async () => {
    const piHome = await makeTempHome();
    const prevSyn = process.env.SYNTHETIC_API_KEY;
    try {
      process.env.SYNTHETIC_API_KEY = "syn-dx-test";
      const report = await runDoctor({ piHome, fix: true, noSandbox: true });
      const authCheck = report.checks.find((c) => c.id === "provider_auth");
      expect(authCheck).toBeDefined();
      expect(authCheck!.status).toBe("pass");
      expect(authCheck!.message).toContain("synthetic (SYNTHETIC_API_KEY)");

      const cliRes = await runCli(["auth", "status", "--pi-home", piHome, "--json"]);
      expect(cliRes.exitCode).toBe(0);
      const parsed = JSON.parse(cliRes.stdout) as {
        builtin: { providerId: string; configured: boolean; detail: string }[];
      };
      const syn = parsed.builtin.find((b) => b.providerId === "synthetic");
      expect(syn).toMatchObject({
        providerId: "synthetic",
        configured: true,
        detail: "SYNTHETIC_API_KEY",
      });
    } finally {
      if (prevSyn === undefined) {
        delete process.env.SYNTHETIC_API_KEY;
      } else {
        process.env.SYNTHETIC_API_KEY = prevSyn;
      }
    }
  });

  it("supports models list --verbose and models set-default", async () => {
    const piHome = await makeTempHome();
    const listRes = await runCli([
      "models",
      "list",
      "--provider",
      "synthetic",
      "--verbose",
      "--pi-home",
      piHome,
      "--json",
    ]);
    expect(listRes.exitCode).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      models: { id: string; profile: string; contextWindow: number; reasoning: boolean }[];
    };
    const large = listJson.models.find((m) => m.id === "synthetic/syn:large:text");
    expect(large).toBeDefined();
    expect(large!.profile).toBe("frontier");
    expect(large!.contextWindow).toBe(524_288);
    expect(large!.reasoning).toBe(true);

    const setRes = await runCli([
      "models",
      "set-default",
      "synthetic/syn:large:text",
      "--pi-home",
      piHome,
      "--json",
    ]);
    expect(setRes.exitCode).toBe(0);
    const manifest = await loadHarnessManifest(path.join(piHome, "harness"));
    expect(manifest.defaultModel).toBe("synthetic/syn:large:text");
  });

  it("supports headless --print with --prompt - (stdin), --max-turns, --json, and --stream-json", async () => {
    let observedMaxTurns: number | undefined;
    let submittedPrompt = "";

    const makeFakeBoot = () => async (opts: { readonly maxTurns?: number }) => {
      observedMaxTurns = opts.maxTurns;
      let listener: ((u: HostConversationUpdate) => void) | undefined;
      const hostClient = {
        watchConversation: (_id: ConversationId, cb: (u: HostConversationUpdate) => void) => {
          listener = cb;
          cb({ conversationId: 1 as ConversationId, entries: [], nestedTools: [] });
          return { stop: () => {} };
        },
        submitPrompt: async (text: string) => {
          submittedPrompt = text;
          listener?.({
            conversationId: 1 as ConversationId,
            entries: [
              {
                id: "e1",
                parentId: null,
                timestamp: Date.now(),
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: `Echo: ${text}` }],
                },
              } as never,
            ],
            nestedTools: [],
          });
        },
      } as unknown as HarsiHostClient;
      return {
        piHome: "/tmp/fake-pi",
        workspaceDir: "/tmp/fake-ws",
        sessionDbPath: "/tmp/fake.sqlite",
        conversationId: 1 as ConversationId,
        hostClient,
        dispose: async () => {},
      };
    };

    const jsonRes = await runCli(
      ["--print", "--prompt", "-", "--max-turns", "4", "--json"],
      { stdinText: "hello from pipe", bootRuntime: makeFakeBoot() },
    );
    expect(jsonRes.exitCode).toBe(0);
    expect(observedMaxTurns).toBe(4);
    expect(submittedPrompt).toBe("hello from pipe");
    const parsed = JSON.parse(jsonRes.stdout) as { ok: boolean; text: string };
    expect(parsed).toMatchObject({ ok: true, text: "Echo: hello from pipe" });

    const streamRes = await runCli(
      ["--print", "--prompt", "stream me", "--stream-json"],
      { bootRuntime: makeFakeBoot() },
    );
    expect(streamRes.exitCode).toBe(0);
    const lines = streamRes.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string; text?: string });
    expect(lines.some((l) => l.type === "entry")).toBe(true);
    expect(lines[lines.length - 1]).toMatchObject({
      type: "result",
      text: "Echo: stream me",
    });
  });
});
