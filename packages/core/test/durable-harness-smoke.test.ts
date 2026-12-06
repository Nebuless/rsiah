import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  contentText,
  createFauxModels,
  createRegistry,
  defineExtension,
  defineTool,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  obj,
  openSqliteHarness,
  str,
} from "@harsi/core";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createEchoExtension() {
  const echoTool = defineTool({
    name: "echo_note",
    description: "Echo a note in uppercase for durable transcript verification.",
    parameters: obj({
      message: str(),
    }),
    replay: "safe",
    async execute(args) {
      return {
        output: [{ type: "text", text: args.message.toUpperCase() }],
        details: { echoed: args.message.toUpperCase() },
      };
    },
  });

  return defineExtension({
    name: "test-echo",
    tools: [echoTool],
  });
}

describe("durable SQLite Harness + faux provider smoke test", () => {
  it("executes a tool-calling turn and persists transcript state across SQLite close and reopen", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "harsi-phase0-"));
    tempDirs.push(tempDir);
    const dbPath = path.join(tempDir, "session.sqlite");

    const { models, faux } = createFauxModels();
    const model = faux.getModel();

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "echo_note",
            { message: "persist-across-restart" },
            { id: "call-echo-1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Completed echo: PERSIST-ACROSS-RESTART")], {
        stopReason: "stop",
      }),
    ]);

    const registry = createRegistry();
    registry.install(createEchoExtension());

    const { harness } = await openSqliteHarness(
      dbPath,
      {
        models,
        registry,
      },
      BACKGROUND_CONTEXT,
    );

    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: {
          provider: model.provider,
          modelId: model.id,
        },
        instructions: "Use echo_note when asked to echo text.",
      },
    });
    harness.resume();

    const firstSubmission = await root.submit(
      {
        type: "input",
        content: "Echo persist-across-restart",
      },
      BACKGROUND_CONTEXT,
    );
    const settledFirst = await firstSubmission.wait(BACKGROUND_CONTEXT);

    expect(settledFirst.status).toBe("done");
    expect(faux.state.callCount).toBe(2);

    const contextBeforeClose = await root.context(BACKGROUND_CONTEXT);
    expect(contextBeforeClose.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);

    const systemBeforeClose = contextBeforeClose.messages[0];
    expect(systemBeforeClose?.role).toBe("system");

    const toolResultBeforeClose = contextBeforeClose.messages[3];
    expect(toolResultBeforeClose?.role).toBe("toolResult");
    if (toolResultBeforeClose?.role === "toolResult") {
      expect(contentText(toolResultBeforeClose.content)).toBe(
        "PERSIST-ACROSS-RESTART",
      );
    }

    const finalAssistantBeforeClose = contextBeforeClose.messages[4];
    expect(finalAssistantBeforeClose?.role).toBe("assistant");
    if (finalAssistantBeforeClose?.role === "assistant") {
      expect(contentText(finalAssistantBeforeClose.content)).toBe(
        "Completed echo: PERSIST-ACROSS-RESTART",
      );
    }

    const usageBeforeClose = await harness.usage(BACKGROUND_CONTEXT);
    await harness.close(BACKGROUND_CONTEXT);

    // Reopen a fresh Harness + Registry + Models against the same SQLite file.
    const { models: reopenedModels, faux: reopenedFaux } = createFauxModels();
    reopenedFaux.setResponses([
      fauxAssistantMessage([fauxText("Turn two after reopen")], {
        stopReason: "stop",
      }),
    ]);

    const reopenedRegistry = createRegistry();
    reopenedRegistry.install(createEchoExtension());

    const { harness: reopenedHarness } = await openSqliteHarness(
      dbPath,
      {
        models: reopenedModels,
        registry: reopenedRegistry,
      },
      BACKGROUND_CONTEXT,
    );

    try {
      const reopenedRoot = await reopenedHarness.root(BACKGROUND_CONTEXT);
      expect(reopenedRoot.id).toBe(root.id);

      const contextAfterReopen = await reopenedRoot.context(BACKGROUND_CONTEXT);
      expect(contextAfterReopen.entries.length).toBe(
        contextBeforeClose.entries.length,
      );
      expect(contextAfterReopen.messages).toEqual(contextBeforeClose.messages);

      const agentAfterReopen = await reopenedRoot.agent(BACKGROUND_CONTEXT);
      expect(agentAfterReopen.model).toEqual({
        provider: model.provider,
        modelId: model.id,
      });
      expect(agentAfterReopen.instructions).toBe(
        "Use echo_note when asked to echo text.",
      );

      const usageAfterReopen = await reopenedHarness.usage(BACKGROUND_CONTEXT);
      expect(usageAfterReopen).toEqual(usageBeforeClose);

      // Verify the reopened harness can continue the persisted conversation.
      reopenedHarness.resume();
      const secondSubmission = await reopenedRoot.submit(
        {
          type: "input",
          content: "Continue after restart",
        },
        BACKGROUND_CONTEXT,
      );
      const settledSecond = await secondSubmission.wait(BACKGROUND_CONTEXT);
      expect(settledSecond.status).toBe("done");

      const finalContext = await reopenedRoot.context(BACKGROUND_CONTEXT);
      expect(finalContext.messages.map((m) => m.role)).toEqual([
        "system",
        "user",
        "assistant",
        "toolResult",
        "assistant",
        "user",
        "assistant",
      ]);

      const lastMessage = finalContext.messages[6];
      expect(lastMessage?.role).toBe("assistant");
      if (lastMessage?.role === "assistant") {
        expect(contentText(lastMessage.content)).toBe("Turn two after reopen");
      }
    } finally {
      await reopenedHarness.close(BACKGROUND_CONTEXT);
    }
  });
});
