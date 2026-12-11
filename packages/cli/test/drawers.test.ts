import type {
  AutocompleteIndex,
  ContextPreviewResult,
  ConversationId,
  CustomProviderCommand,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  SimRecordSummary,
  SkillManagementCommand,
  WatchEnd,
  WatchHandle,
} from "@harsi/core";
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_THEMES,
  CustomProviderDrawer,
  SkillsDrawer,
  compileTheme,
} from "../src/index.js";

function makeStubWatch<T>(value: T): WatchHandle<T> {
  return {
    value,
    closed: Promise.resolve({ kind: "stopped" } satisfies WatchEnd),
    start() {},
    async stop() {
      return { kind: "stopped" };
    },
  };
}

function createDrawerSpyHostClient(): {
  client: HarsiHostClient;
  providerCommands: CustomProviderCommand[];
  skillCommands: SkillManagementCommand[];
} {
  const providerCommands: CustomProviderCommand[] = [];
  const skillCommands: SkillManagementCommand[] = [];

  const providersState: Array<Record<string, unknown>> = [
    {
      slug: "acme-llm",
      name: "Acme LLM",
      protocol: "openai-completions",
      baseUrl: "https://api.acme.example/v1",
      authMode: "api_key",
      envVar: "ACME_API_KEY",
      models: [{ id: "acme-70b" }],
      compat: { supportsStore: false },
    },
  ];
  const hasSecretBySlug: Record<string, boolean> = { "acme-llm": true };

  const skillsState: Array<{
    slug: string;
    name: string;
    description: string;
    path: string;
    source: "global" | "project" | "synthesized";
    synthesized?: boolean;
    enabled: boolean;
    content: string;
  }> = [
    {
      slug: "global-lint",
      name: "Global Lint",
      description: "Global lint checklist",
      path: "/home/user/.pi/skills/global-lint/SKILL.md",
      source: "global",
      enabled: true,
      content: "---\nname: Global Lint\n---\n# Global Lint\nRun checks.",
    },
    {
      slug: "proj-deploy",
      name: "Project Deploy",
      description: "Project deploy steps",
      path: "/repo/.pi/skills/proj-deploy/SKILL.md",
      source: "project",
      enabled: true,
      content: "---\nname: Project Deploy\n---\n# Project Deploy\nVerify staging.",
    },
    {
      slug: "synth-fix",
      name: "Synthesized Fix",
      description: "RSI synthesized helper",
      path: "/home/user/.pi/harness/skills/synth-fix/SKILL.md",
      source: "synthesized",
      synthesized: true,
      enabled: false,
      content: "---\nname: Synthesized Fix\n---\n# Synthesized Fix\nCheck edge cases.",
    },
  ];

  const client: HarsiHostClient = {
    watchConversation: (_id: ConversationId, _cb) =>
      makeStubWatch<HostConversationUpdate>({
        conversationId: 1 as ConversationId,
        entries: [],
        nestedTools: [],
      }),
    watchTaskGraph: (_cb) => makeStubWatch<HostTaskGraphSnapshot>({ nodes: [] }),
    watchStatus: (_cb) =>
      makeStubWatch<HostStatusSnapshot>({
        role: "coder",
        model: "anthropic/claude-sonnet-4",
        modelProfile: "frontier",
        harnessSha: "abc1234",
        sessionOverlayCount: 0,
        sandboxMode: "enforced",
        rsiPaused: false,
        usageUsd: 0,
        contextTokens: 0,
        diagnostics: [],
      }),
    async submitPrompt() {},
    async switchModel() {},
    async switchRole() {},
    async resolveCheckpoint() {},
    async steerSubagent() {},
    async stopSubagent() {},
    async retrySubagent() {},
    async getHarnessDiff() {
      return "";
    },
    async undoLastHarnessEdit() {},
    async setRsiPaused() {},
    async previewContext(convId: ConversationId): Promise<ContextPreviewResult> {
      return {
        conversationId: convId,
        sections: [],
        cacheBoundarySectionIndex: 0,
        totalTokens: 0,
      };
    },
    async listSimRecords(): Promise<readonly SimRecordSummary[]> {
      return [];
    },
    async getAutocompleteIndex(): Promise<AutocompleteIndex> {
      return {
        commands: [],
        workflows: [],
        skills: skillsState.filter((s) => s.enabled).map((s) => s.slug),
        roles: [],
        workspaceFiles: [],
        engramTopics: [],
      };
    },
    async manageCustomProviders(command: CustomProviderCommand) {
      providerCommands.push(command);
      if (command.action === "list") {
        return {
          providers: providersState,
          hasSecretBySlug: { ...hasSecretBySlug },
        };
      }
      if (command.action === "upsert") {
        const slug = command.slug ?? String(command.payload?.slug ?? "");
        const idx = providersState.findIndex((p) => p.slug === slug);
        const entry = {
          slug,
          ...(command.payload ?? {}),
        };
        delete (entry as Record<string, unknown>).apiKey;
        if (idx >= 0) {
          providersState[idx] = entry;
        } else {
          providersState.push(entry);
        }
        if (typeof command.payload?.apiKey === "string" && command.payload.apiKey.length > 0) {
          hasSecretBySlug[slug] = true;
        }
        return { ok: true, slug };
      }
      if (command.action === "discover") {
        return {
          ok: true,
          slug: command.slug,
          discoveredModels: ["acme-70b", "acme-8b-fast"],
        };
      }
      if (command.action === "test") {
        return {
          ok: true,
          slug: command.slug,
          reachable: true,
          status: 200,
        };
      }
      if (command.action === "sync") {
        return {
          ok: true,
          modelsDevSynced: true,
          providerCount: providersState.length,
        };
      }
      if (command.action === "remove") {
        const idx = providersState.findIndex((p) => p.slug === command.slug);
        if (idx >= 0) {
          providersState.splice(idx, 1);
        }
        delete hasSecretBySlug[command.slug ?? ""];
        return { ok: true, removed: true };
      }
      return {};
    },
    async manageSkills(command: SkillManagementCommand) {
      skillCommands.push(command);
      if (command.action === "list") {
        return {
          skills: skillsState.map((s) => ({
            slug: s.slug,
            name: s.name,
            description: s.description,
            path: s.path,
            source: s.source,
            ...(s.synthesized ? { synthesized: true } : {}),
            enabled: s.enabled,
          })),
        };
      }
      if (command.action === "inspect") {
        const found = skillsState.find((s) => s.slug === command.slug);
        if (!found) {
          return { found: false };
        }
        return {
          found: true,
          slug: found.slug,
          path: found.path,
          content: found.content,
        };
      }
      if (command.action === "toggle") {
        const found = skillsState.find((s) => s.slug === command.slug);
        if (found) {
          found.enabled = command.enabled ?? !found.enabled;
        }
        return { ok: true, slug: command.slug, enabled: found?.enabled };
      }
      if (command.action === "create" || command.action === "install") {
        const slug = command.slug ?? String(command.payload?.slug ?? "");
        const content =
          command.source ?? String(command.payload?.content ?? "");
        skillsState.push({
          slug,
          name: String(command.payload?.title ?? slug),
          description: String(command.payload?.description ?? ""),
          path: `/home/user/.pi/harness/skills/${slug}/SKILL.md`,
          source: "synthesized",
          synthesized: true,
          enabled: true,
          content,
        });
        return { ok: true, slug };
      }
      if (command.action === "remove") {
        const idx = skillsState.findIndex((s) => s.slug === command.slug);
        if (idx >= 0) {
          skillsState.splice(idx, 1);
        }
        return { ok: true, removed: true };
      }
      return {};
    },
    async runOAuthLogin() {},
  };

  return { client, providerCommands, skillCommands };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("CustomProviderDrawer", () => {
  it("lists, upserts with masked-secret non-leakage, discovers, tests, syncs, and deletes providers", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createDrawerSpyHostClient();
    const drawer = new CustomProviderDrawer({
      theme,
      hostClient: spy.client,
    });

    await drawer.refreshFromHost();
    expect(drawer.getProviders()).toHaveLength(1);
    const listRendered = drawer.render(110).join("\n");
    expect(listRendered).toContain("acme-llm");
    expect(listRendered).toContain("openai-completions");
    expect(listRendered).toContain("[key:set]");

    // Discover models (d), Test connection (t), Sync models.dev (s)
    drawer.handleInput("d");
    await flushMicrotasks();
    expect(spy.providerCommands.some((c) => c.action === "discover" && c.slug === "acme-llm")).toBe(true);
    expect(drawer.render(110).join("\n")).toContain("acme-8b-fast");

    drawer.handleInput("t");
    await flushMicrotasks();
    expect(spy.providerCommands.some((c) => c.action === "test" && c.slug === "acme-llm")).toBe(true);

    drawer.handleInput("s");
    await flushMicrotasks();
    expect(spy.providerCommands.some((c) => c.action === "sync")).toBe(true);

    // Open Add form (a), fill slug, baseUrl, protocol, authMode, and secret API key
    drawer.handleInput("a");
    expect(drawer.getMode()).toBe("form");

    for (const ch of "local-proxy") {
      drawer.handleInput(ch);
    }
    drawer.handleInput("\t"); // baseUrl
    for (const ch of "https://proxy.local/v1") {
      drawer.handleInput(ch);
    }
    drawer.handleInput("\t"); // protocol
    drawer.handleInput("\t"); // authMode
    drawer.handleInput("\t"); // apiKey

    const rawSecret = "sk-live-SUPER_SECRET_TOKEN_987654";
    for (const ch of rawSecret) {
      drawer.handleInput(ch);
    }

    // Strict masked-secret non-leakage assertion across every rendered line
    const formLines = drawer.render(110);
    const joinedForm = formLines.join("\n");
    expect(joinedForm).toContain("•".repeat(rawSecret.length));
    expect(joinedForm).not.toContain(rawSecret);
    expect(joinedForm).not.toContain("SUPER_SECRET_TOKEN");
    expect(drawer.getMaskedSecret()).toBe("•".repeat(rawSecret.length));

    // Save via Ctrl+S
    drawer.handleInput("\x13");
    await flushMicrotasks();

    const upsertCmd = spy.providerCommands.find(
      (c) => c.action === "upsert" && c.slug === "local-proxy",
    );
    expect(upsertCmd).toBeDefined();
    expect(upsertCmd?.payload?.apiKey).toBe(rawSecret);
    expect(drawer.getMode()).toBe("list");
    expect(drawer.getProviders().map((p) => p.slug)).toContain("local-proxy");

    // Re-render list and ensure raw secret never appears in any rendered line
    const afterSaveRendered = drawer.render(110).join("\n");
    expect(afterSaveRendered).not.toContain(rawSecret);
    expect(afterSaveRendered).not.toContain("SUPER_SECRET_TOKEN");

    // Verify secret buffer is wiped when opening form, typing into apiKey, and canceling via Esc
    drawer.handleInput("a");
    drawer.handleInput("\t"); // baseUrl
    drawer.handleInput("\t"); // protocol
    drawer.handleInput("\t"); // authMode
    drawer.handleInput("\t"); // apiKey
    const ephemeralSecret = "ephemeral-secret-xyz";
    for (const ch of ephemeralSecret) {
      drawer.handleInput(ch);
    }
    expect(drawer.getMaskedSecret()).toBe("•".repeat(ephemeralSecret.length));
    expect(drawer.handleEscape()).toBe(true);
    expect(drawer.getMaskedSecret()).toBe("");

    // Delete newly created provider (already selected right after save, press x)
    expect(drawer.getSelectedProvider()?.slug).toBe("local-proxy");
    drawer.handleInput("x");
    await flushMicrotasks();
    expect(spy.providerCommands.some((c) => c.action === "remove" && c.slug === "local-proxy")).toBe(true);
    expect(drawer.getProviders().map((p) => p.slug)).not.toContain("local-proxy");
  });

  it("auto-discovers accessible models on save, retains syncState models across drawer close/reopen, and handles discovery failure gracefully", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createDrawerSpyHostClient();
    const syncProviders: Record<string, { discoveredModels: Array<{ id: string }> }> = {};
    const baseManage = spy.client.manageCustomProviders.bind(spy.client);
    let failNextDiscover = false;

    spy.client.manageCustomProviders = async (command) => {
      if (command.action === "list") {
        const res = await baseManage(command);
        return {
          ...res,
          config: { version: 1, providers: res.providers },
          syncState: { version: 1, providers: syncProviders },
        };
      }
      if (command.action === "discover" && command.slug) {
        spy.providerCommands.push(command);
        if (failNextDiscover) {
          throw new Error("ECONNREFUSED");
        }
        const discovered = [{ id: "qwen3-32b" }, { id: "llama3.3-70b" }];
        syncProviders[`custom.${command.slug}`] = { discoveredModels: discovered };
        return { ok: true, slug: command.slug, models: discovered, count: discovered.length };
      }
      return baseManage(command);
    };

    const onProvidersChanged = vi.fn(async () => {});
    const drawer = new CustomProviderDrawer({
      theme,
      hostClient: spy.client,
      onProvidersChanged,
    });
    await drawer.refreshFromHost();

    // Add provider with empty Models field; Ctrl+S should upsert AND auto-discover
    drawer.handleInput("a");
    for (const ch of "ollama-box") drawer.handleInput(ch);
    drawer.handleInput("\t"); // baseUrl
    for (const ch of "http://127.0.0.1:11434/v1") drawer.handleInput(ch);
    drawer.handleInput("\x13"); // Ctrl+S
    await flushMicrotasks();

    expect(
      spy.providerCommands.some((c) => c.action === "discover" && c.slug === "ollama-box"),
    ).toBe(true);
    expect(onProvidersChanged).toHaveBeenCalled();
    expect(drawer.getMode()).toBe("list");
    expect(drawer.getSelectedProvider()?.models).toEqual(["qwen3-32b", "llama3.3-70b"]);
    const firstRender = drawer.render(110).join("\n");
    expect(firstRender).toContain("(2 models)");
    expect(firstRender).toContain("qwen3-32b, llama3.3-70b");

    // Simulate closing the drawer and reopening a fresh drawer instance from host list payload
    drawer.dispose();
    const reopenedListPayload = await spy.client.manageCustomProviders({ action: "list" });
    const reopened = new CustomProviderDrawer({
      theme,
      hostClient: spy.client,
      initialData: reopenedListPayload,
    });
    // Move selection away and back
    reopened.handleInput("j");
    expect(reopened.getSelectedProvider()?.slug).toBe("ollama-box");
    expect(reopened.getSelectedProvider()?.models).toEqual(["qwen3-32b", "llama3.3-70b"]);
    const reopenedRender = reopened.render(110).join("\n");
    expect(reopenedRender).toContain("(2 models)");
    expect(reopenedRender).toContain("qwen3-32b, llama3.3-70b");

    // Discovery failure after save still keeps provider saved in list mode
    failNextDiscover = true;
    reopened.handleInput("a");
    for (const ch of "offline-gw") reopened.handleInput(ch);
    reopened.handleInput("\t");
    for (const ch of "http://127.0.0.1:19999/v1") reopened.handleInput(ch);
    reopened.handleInput("\x13");
    await flushMicrotasks();

    expect(reopened.getMode()).toBe("list");
    expect(reopened.getProviders().map((p) => p.slug)).toContain("offline-gw");
    expect(reopened.getStatusMessage()).toContain("Saved custom.offline-gw");
    expect(reopened.getStatusMessage()).toContain("discovery failed");
  });
});

describe("SkillsDrawer", () => {
  it("lists skills with [G]/[P]/[S] badges, previews SKILL.md, toggles, creates, deletes, and inserts into EditorBar", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createDrawerSpyHostClient();
    const onInsertSkill = vi.fn();
    const onClose = vi.fn();

    const drawer = new SkillsDrawer({
      theme,
      hostClient: spy.client,
      onInsertSkill,
      onClose,
    });

    await drawer.refreshFromHost();
    const rendered = drawer.render(110).join("\n");
    expect(rendered).toContain("[G]");
    expect(rendered).toContain("[P]");
    expect(rendered).toContain("[S]");
    expect(rendered).toContain("/skill:global-lint");
    expect(rendered).toContain("/skill:proj-deploy");
    expect(rendered).toContain("/skill:synth-fix");

    // Preview SKILL.md (Enter)
    drawer.handleInput("\r");
    await flushMicrotasks();
    expect(drawer.getMode()).toBe("preview");
    expect(drawer.render(110).join("\n")).toContain("# Global Lint");

    // Return to list via handleEscape
    expect(drawer.handleEscape()).toBe(true);
    expect(drawer.getMode()).toBe("list");

    // Toggle selected skill (t)
    drawer.handleInput("t");
    await flushMicrotasks();
    expect(
      spy.skillCommands.some(
        (c) => c.action === "toggle" && c.slug === "global-lint" && c.enabled === false,
      ),
    ).toBe(true);

    // Insert selected skill into EditorBar (i)
    drawer.handleInput("i");
    expect(onInsertSkill).toHaveBeenCalledWith("global-lint");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Create a new skill (c)
    drawer.handleInput("c");
    expect(drawer.getMode()).toBe("create");
    for (const ch of "custom-audit") {
      drawer.handleInput(ch);
    }
    drawer.handleInput("\t"); // title
    for (const ch of "Custom Audit") {
      drawer.handleInput(ch);
    }
    drawer.handleInput("\t"); // description
    for (const ch of "Audit checklist") {
      drawer.handleInput(ch);
    }
    drawer.handleInput("\t"); // content
    for (const ch of "# Custom Audit Step 1") {
      drawer.handleInput(ch);
    }
    drawer.handleInput("\x13"); // Ctrl+S
    await flushMicrotasks();

    expect(
      spy.skillCommands.some(
        (c) => c.action === "create" && c.slug === "custom-audit",
      ),
    ).toBe(true);
    expect(drawer.getMode()).toBe("list");
    expect(drawer.getSkills().map((s) => s.slug)).toContain("custom-audit");

    // Delete created skill (x)
    expect(drawer.getSelectedSkill()?.slug).toBe("custom-audit");
    drawer.handleInput("x");
    await flushMicrotasks();
    expect(
      spy.skillCommands.some(
        (c) => c.action === "remove" && c.slug === "custom-audit",
      ),
    ).toBe(true);
    expect(drawer.getSkills().map((s) => s.slug)).not.toContain("custom-audit");
  });
});
