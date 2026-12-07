import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  clampThinkingLevel,
  createModels,
  MODEL_THINKING_LEVELS,
  type HarsiHostClient,
  type ModelThinkingLevel,
} from "@harsi/core";
import {
  syncCustomProvidersIntoModels,
  upsertCustomProvider,
} from "@harsi/providers";
import { describe, expect, it, vi } from "vitest";
import { CommandDispatcher } from "../src/commands/handlers.js";
import { parseCommandInput } from "../src/commands/parser.js";
import { AutocompleteEngine } from "../src/components/autocomplete.js";
import {
  createDefaultHostStatus,
  createEmptyTaskGraph,
  StatusFooter,
} from "../src/components/status-footer.js";
import { parseInteractiveCliArgs } from "../src/main.js";
import { TuiSlotRegistry } from "../src/slots/registry.js";
import { HARSI_MIDNIGHT_THEME } from "../src/theme/defaults.js";
import { compileTheme } from "../src/theme/loader.js";

function createMockHostClient(
  onSetThinkingLevel: (level: ModelThinkingLevel) => Promise<void> | void,
): HarsiHostClient {
  return {
    watchConversation: () => {
      throw new Error("not used");
    },
    watchTaskGraph: () => {
      throw new Error("not used");
    },
    watchStatus: () => {
      throw new Error("not used");
    },
    submitPrompt: async () => undefined,
    switchModel: async () => undefined,
    switchRole: async () => undefined,
    setThinkingLevel: async (level) => {
      await onSetThinkingLevel(level);
    },
    resolveCheckpoint: async () => undefined,
    steerSubagent: async () => undefined,
    stopSubagent: async () => undefined,
    retrySubagent: async () => undefined,
    getHarnessDiff: async () => "",
    undoLastHarnessEdit: async () => undefined,
    setRsiPaused: async () => undefined,
    previewContext: async () => ({
      conversationId: 1 as never,
      sections: [],
      cacheBoundarySectionIndex: 0,
      totalTokens: 0,
    }),
    listSimRecords: async () => [],
    getAutocompleteIndex: async () => ({
      commands: ["/reasoning", "/model", "/role"],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    }),
    manageCustomProviders: async () => ({}),
    manageSkills: async () => ({}),
    runOAuthLogin: async () => undefined,
  };
}

describe("/reasoning command, Tab completion & crtxi-1 thinkingLevelMap", () => {
  it("parses /reasoning and provides Tab completion for both command and levels", () => {
    const parsed = parseCommandInput("/reasoning high");
    expect(parsed.kind).toBe("command");
    if (parsed.kind === "command") {
      expect(parsed.canonicalName).toBe("/reasoning");
      expect(parsed.args).toEqual(["high"]);
    }

    const engine = new AutocompleteEngine({
      index: {
        commands: ["/reasoning", "/model", "/role"],
        workflows: [],
        skills: [],
        roles: ["developer"],
        workspaceFiles: [],
        engramTopics: [],
      },
    });

    // Command completion: `/reas` -> `/reasoning`
    const cmdRes = engine.queryInput("/reas");
    expect(cmdRes?.kind).toBe("slash");
    expect(cmdRes?.items[0]?.value).toBe("/reasoning");

    const appliedCmd = engine.applyCompletion(
      ["/reas"],
      0,
      5,
      cmdRes!.items[0]!,
      cmdRes!.prefix,
    );
    expect(appliedCmd.lines[0]).toBe("/reasoning ");

    // Argument completion after `/reasoning `: all 7 levels
    expect(engine.shouldTriggerFileCompletion(["/reasoning "], 0, 11)).toBe(true);
    const allLevels = engine.queryInput("/reasoning ");
    expect(allLevels?.kind).toBe("argument");
    expect(allLevels?.items.map((i) => i.value)).toEqual(
      expect.arrayContaining([...MODEL_THINKING_LEVELS]),
    );

    // Prefix completion: `/reasoning xh` -> `xhigh`
    const xhRes = engine.queryInput("/reasoning xh");
    expect(xhRes?.kind).toBe("argument");
    expect(xhRes?.items[0]?.value).toBe("xhigh");

    const appliedLevel = engine.applyCompletion(
      ["/reasoning xh"],
      0,
      13,
      xhRes!.items[0]!,
      xhRes!.prefix,
    );
    expect(appliedLevel.lines[0]).toBe("/reasoning xhigh ");
  });

  it("dispatches /reasoning to hostClient.setThinkingLevel and validates input", async () => {
    const setSpy = vi.fn<(level: ModelThinkingLevel) => void>();
    let currentLevel: ModelThinkingLevel = "off";
    const client = createMockHostClient((level) => {
      currentLevel = level;
      setSpy(level);
    });
    const dispatcher = new CommandDispatcher({
      hostClient: client,
      getStatus: () => ({
        ...createDefaultHostStatus(),
        thinkingLevel: currentLevel,
      }),
    });

    const highRes = await dispatcher.dispatch("/reasoning high");
    expect(highRes.ok).toBe(true);
    expect(highRes.message).toContain("high");
    expect(setSpy).toHaveBeenCalledWith("high");

    const statusRes = await dispatcher.dispatch("/reasoning");
    expect(statusRes.ok).toBe(true);
    expect(statusRes.message).toContain("high");

    // `none` alias normalizes to `off`
    const noneRes = await dispatcher.dispatch("/reasoning none");
    expect(noneRes.ok).toBe(true);
    expect(setSpy).toHaveBeenLastCalledWith("off");

    const badRes = await dispatcher.dispatch("/reasoning turbo");
    expect(badRes.ok).toBe(false);
    expect(badRes.message).toContain("Invalid reasoning level");
  });

  it("renders [reasoning:<level>] badge in StatusFooter only when enabled", () => {
    const slots = new TuiSlotRegistry();
    const theme = compileTheme(HARSI_MIDNIGHT_THEME);
    const footerOff = new StatusFooter(
      {
        status: { ...createDefaultHostStatus(), thinkingLevel: "off" },
        taskGraph: createEmptyTaskGraph(),
        theme,
      },
      slots,
    );
    expect(footerOff.render(120).join("\n")).not.toContain("reasoning:");

    const footerHigh = new StatusFooter(
      {
        status: { ...createDefaultHostStatus(), thinkingLevel: "high" },
        taskGraph: createEmptyTaskGraph(),
        theme,
      },
      slots,
    );
    expect(footerHigh.render(120).join("\n")).toContain("[reasoning:high]");
  });

  it("parses --reasoning and --thinking CLI flags", () => {
    const ok1 = parseInteractiveCliArgs(["--reasoning", "xhigh"]);
    expect(ok1.ok).toBe(true);
    if (ok1.ok) {
      expect(ok1.options.thinkingLevel).toBe("xhigh");
    }

    const ok2 = parseInteractiveCliArgs(["--thinking=medium"]);
    expect(ok2.ok).toBe(true);
    if (ok2.ok) {
      expect(ok2.options.thinkingLevel).toBe("medium");
    }

    const bad = parseInteractiveCliArgs(["--reasoning", "ultra"]);
    expect(bad.ok).toBe(false);
  });

  it("preserves thinkingLevelMap on custom providers so xhigh/max are not clamped", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "harsi-reasoning-test-"));
    try {
      await upsertCustomProvider(
        tmp,
        {
          slug: "crtxi-test",
          name: "CRTXI Test",
          protocol: "openai-completions",
          baseUrl: "https://example.invalid/v1",
          models: [
            {
              id: "gpt-6.2-sol",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: "low",
                medium: "medium",
                high: "high",
                xhigh: "xhigh",
                max: "max",
              },
            },
          ],
        },
        { apiKey: "test-key" },
      );

      const models = createModels();
      await syncCustomProvidersIntoModels(models, tmp);
      const model = models.getModel("custom.crtxi-test", "gpt-6.2-sol");
      expect(model).toBeDefined();
      expect(model?.reasoning).toBe(true);
      expect(clampThinkingLevel(model!, "xhigh")).toBe("xhigh");
      expect(clampThinkingLevel(model!, "max")).toBe("max");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
