import { describe, expect, it } from "vitest";
import {
  AutocompleteEngine,
  TuiSlotRegistry,
} from "../src/index.js";

function buildLargeWorkspaceFiles(count: number): string[] {
  const dirs = [
    "packages/core/src",
    "packages/cli/src/components",
    "packages/cli/src/commands",
    "packages/providers/src",
    "packages/memory/src",
    "packages/workflows/src",
    "packages/guardrails/src",
    "packages/repl/src",
    "packages/rsi/src",
  ];
  const files: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const dir = dirs[i % dirs.length] ?? "src";
    files.push(`${dir}/module-${String(i).padStart(4, "0")}.ts`);
  }
  files.push("src/auth/jwt-verifier.ts");
  files.push("src/auth/session-store.ts");
  files.push("packages/cli/src/components/autocomplete.ts");
  return files;
}

describe("AutocompleteEngine", () => {
  it("completes fuzzy search across 5,000+ workspace files in under 15 ms per query", () => {
    const workspaceFiles = buildLargeWorkspaceFiles(5_000);
    const engine = new AutocompleteEngine({
      index: {
        commands: ["/scout", "/review", "/model", "/role", "/harness undo", "/sim"],
        workflows: ["scout-auth", "write-tests"],
        skills: ["security-audit", "ts-monorepo"],
        roles: ["coder", "reviewer", "architect"],
        workspaceFiles,
        engramTopics: ["architecture/auth-model", "bugs/jwt-expiry"],
      },
    });

    const queries = ["@jwtver", "@autocomplete", "@mod4999", "@auth"];
    for (const query of queries) {
      const start = performance.now();
      const result = engine.queryInput(query);
      const elapsedMs = performance.now() - start;

      expect(result).not.toBeNull();
      expect(result?.items.length ?? 0).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(15);
    }

    const jwtMatch = engine.queryPrefix("@jwtver", 5);
    expect(jwtMatch[0]?.value).toBe("src/auth/jwt-verifier.ts");
  });

  it("supports /, @, #, and $ prefixes with source/scope badges and completion application", () => {
    const slots = new TuiSlotRegistry();
    slots.registerSlashCommand({
      id: "deploy-slot",
      name: "/deploy",
      description: "Deploy current release",
      execute: () => {},
      getArgumentCompletions: (prefix) =>
        ["staging", "production"]
          .filter((env) => env.startsWith(prefix))
          .map((env) => ({ value: env, label: env, description: "Target env" })),
    });

    const engine = new AutocompleteEngine({
      slots,
      skillScopes: {
        "security-audit": "G",
        "ts-monorepo": "P",
        "session-fix": "S",
      },
      index: {
        commands: ["/scout", "/role", "/model", "/harness diff", "/harness undo", "/sim"],
        workflows: ["deep-audit"],
        skills: ["security-audit", "ts-monorepo", "session-fix"],
        roles: ["reviewer", "architect"],
        workspaceFiles: ["src/auth.ts", "README.md"],
        engramTopics: ["architecture/auth-model", "decisions/db-pool"],
      },
    });

    // `/` commands, workflows, skills ([G]/[P]/[S]), and custom slot commands
    const slashAll = engine.queryPrefix("/", 20);
    expect(slashAll.some((i) => i.value === "/scout" && i.badge === "cmd")).toBe(true);
    expect(slashAll.some((i) => i.value === "/deep-audit" && i.badge === "wf")).toBe(true);
    expect(slashAll.some((i) => i.value === "/deploy" && i.badge === "cmd")).toBe(true);
    expect(slashAll.some((i) => i.value === "/skill:security-audit" && i.badge === "G")).toBe(true);
    expect(slashAll.some((i) => i.value === "/skill:ts-monorepo" && i.badge === "P")).toBe(true);
    expect(slashAll.some((i) => i.value === "/skill:session-fix" && i.badge === "S")).toBe(true);

    // Mid-line `/skill:` stacking still triggers `/` autocomplete
    const midLineSlash = engine.queryInput("/role reviewer /skill:sec");
    expect(midLineSlash?.kind).toBe("slash");
    expect(midLineSlash?.items[0]?.value).toBe("/skill:security-audit");

    // `@` files
    const fileResult = engine.queryInput("Check @au");
    expect(fileResult?.kind).toBe("file");
    expect(fileResult?.items[0]?.value).toBe("src/auth.ts");
    const appliedFile = engine.applyCompletion(
      ["Check @au"],
      0,
      9,
      fileResult!.items[0]!,
      "@au",
    );
    expect(appliedFile.lines[0]).toBe("Check @src/auth.ts ");

    // `#` roles
    const roleResult = engine.queryInput("#rev");
    expect(roleResult?.kind).toBe("role");
    expect(roleResult?.items[0]?.value).toBe("reviewer");
    const appliedRole = engine.applyCompletion(
      ["#rev"],
      0,
      4,
      roleResult!.items[0]!,
      "#rev",
    );
    expect(appliedRole.lines[0]).toBe("#reviewer ");

    // `$` Engram memories
    const memResult = engine.queryInput("Recall $arch");
    expect(memResult?.kind).toBe("memory");
    expect(memResult?.items[0]?.value).toBe("architecture/auth-model");
    const appliedMem = engine.applyCompletion(
      ["Recall $arch"],
      0,
      12,
      memResult!.items[0]!,
      "$arch",
    );
    expect(appliedMem.lines[0]).toBe("Recall $architecture/auth-model ");
  });

  it("provides Tab contextual argument completions for /role, /model, /harness undo, /sim, and custom commands", () => {
    const slots = new TuiSlotRegistry();
    slots.registerSlashCommand({
      name: "/deploy",
      description: "Deploy target",
      execute: () => {},
      getArgumentCompletions: (prefix) =>
        ["staging", "production"]
          .filter((env) => env.startsWith(prefix))
          .map((env) => ({ value: env, label: env })),
    });

    const engine = new AutocompleteEngine({
      slots,
      models: ["claude-sonnet-4", "gpt-5", "gemini-2.5-pro"],
      simRootCauses: ["rc-auth-drift", "rc-timeout-spike"],
      index: {
        commands: ["/role", "/model", "/harness undo", "/sim"],
        workflows: [],
        skills: [],
        roles: ["coder", "reviewer"],
        workspaceFiles: [],
        engramTopics: [],
      },
    });

    const roleArgs = engine.queryInput("/role ", { force: true });
    expect(roleArgs?.kind).toBe("argument");
    expect(roleArgs?.items.map((i) => i.value)).toEqual(["coder", "reviewer"]);

    const modelArgs = engine.queryInput("/model cl", { force: true });
    expect(modelArgs?.kind).toBe("argument");
    expect(modelArgs?.items[0]?.value).toBe("claude-sonnet-4");

    const undoArgs = engine.queryInput("/harness undo ", { force: true });
    expect(undoArgs?.kind).toBe("argument");
    expect(undoArgs?.items.some((i) => i.value === "--log-to-sim")).toBe(true);
    expect(undoArgs?.items.some((i) => i.value === "--no-log-to-sim")).toBe(true);

    const simArgs = engine.queryInput("/sim rc-au", { force: true });
    expect(simArgs?.kind).toBe("argument");
    expect(simArgs?.items[0]?.value).toBe("rc-auth-drift");

    const customArgs = engine.queryInput("/deploy st", { force: true });
    expect(customArgs?.kind).toBe("argument");
    expect(customArgs?.items[0]?.value).toBe("staging");
  });
});
