import path from "node:path";
import { parseArgs } from "node:util";
import {
  isModelProfile,
  DEFAULT_HARNESS_MANIFEST,
  getSupportedThinkingLevels,
  loadHarnessManifest,
  type ConversationId,
} from "@harsi/core";
import {
  checkModelToolCall,
  createHarsiModels,
  resolveOrRegisterModel,
} from "@harsi/providers";
import {
  computeAutoCompactThresholdTokens,
  getModelProfileConfig,
  previewContext,
  resolveModelProfile,
} from "@harsi/repl";
import { resolveRole } from "@harsi/roles";
import { resolveDefaultPiHome } from "./live-runtime.js";
import { registerLocal, REGISTER_LOCAL_USAGE } from "./register-local.js";
import type { CliRunResult } from "./main.js";

export const MODEL_USAGE = [
  REGISTER_LOCAL_USAGE,
  "  harsi models list [--provider <id>] [--search <text>] [--pi-home <dir>] [--json]",
  "  harsi models inspect <alias|provider/model> [--role <name>] [--profile <small|frontier>] [--workspace <dir>] [--pi-home <dir>] [--json]",
  "  harsi models check <alias|provider/model> [--pi-home <dir>] [--json]  (live; may incur charges)",
] as const;

async function readManifest(piHome: string) {
  try {
    return await loadHarnessManifest(path.join(piHome, "harness"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return DEFAULT_HARNESS_MANIFEST;
    throw error;
  }
}

/** Catalog and planning do not resolve credentials, refresh providers, or boot a host. */
export async function runModelsCommand(
  args: readonly string[],
): Promise<CliRunResult> {
  const [action, ...rest] = args;
  const usage = MODEL_USAGE.join("\n");
  const failure = (message: string): CliRunResult => ({
    exitCode: 1,
    stderr: `${message}\n`,
    stdout: "",
  });
  if (action === "--help" || action === "-h")
    return { exitCode: 0, stdout: `${usage}\n`, stderr: "" };
  try {
    if (action === "add-local") return await registerLocal(rest);
    if (action !== "list" && action !== "inspect" && action !== "check")
      return failure(usage);
    const string = { type: "string" } as const;
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        "pi-home": string,
        json: { type: "boolean" },
        provider: string,
        search: string,
        role: string,
        workspace: string,
        profile: string,
      },
    });
    if (
      (action !== "list" &&
        (values.provider !== undefined || values.search !== undefined)) ||
      (action !== "inspect" &&
        (values.role !== undefined ||
          values.workspace !== undefined ||
          values.profile !== undefined))
    )
      return failure(usage);
    if (
      positionals.length !== (action === "list" ? 0 : 1) ||
      positionals.some((p) => !p.trim())
    )
      return failure(usage);
    const result = (data: unknown, text: string, ok = true): CliRunResult => ({
      exitCode: ok ? 0 : 1,
      stderr: "",
      stdout: `${values.json ? JSON.stringify(data, null, 2) : text}\n`,
    });
    const piHome = resolveDefaultPiHome(values["pi-home"]);
    const { models } = await createHarsiModels({ piHome });
    if (action === "list") {
      if (values.provider && !models.getProvider(values.provider))
        return failure(`Unknown provider: ${values.provider}`);
      const search = values.search?.toLowerCase() ?? "";
      const ids = models
        .getModels(values.provider)
        .map((m) => `${m.provider}/${m.id}`)
        .filter((id) => id.toLowerCase().includes(search))
        .sort();
      return result(
        { models: ids },
        ids.join("\n") || "No matching chat models.",
      );
    }
    const manifest = await readManifest(piHome);
    const resolved = await resolveOrRegisterModel({
      perCallModel: positionals[0]!,
      models,
      manifest,
      piHome,
    });
    const { model, resolvedTarget: target } = resolved;
    if (!model)
      return failure(
        `Unknown model: ${target}. Use 'harsi models list' to see registered chat models.`,
      );
    if (action === "check") {
      const check = await checkModelToolCall(models, model);
      return result(
        { model: target, ...check },
        `${target}: ${check.ok ? "PASS" : "FAIL"} (${check.stage}): ${check.detail}`,
        check.ok,
      );
    }
    const { role } = await resolveRole(values.role ?? "developer", {
      piHome,
      repoDir: path.resolve(values.workspace ?? process.cwd()),
    });
    if (values.profile !== undefined && !isModelProfile(values.profile))
      return failure("Expected --profile small or frontier");
    const config = values.profile
      ? getModelProfileConfig(values.profile)
      : resolveModelProfile(model, manifest);
    // On explicit-model startup the live host builds its primer from the ID;
    // execution resolves the model descriptor again for each cell.
    const primerProfile =
      values.profile ?? resolveModelProfile(model.id, manifest).profile;
    const { totalTokens, sections } = await previewContext({
      piHome,
      modelProfile: primerProfile,
      conversationId: 0 as ConversationId,
      roleBody: role.body,
      allowedNamespaces: role.allowedNamespaces,
    });
    const compactAtTokens =
      computeAutoCompactThresholdTokens(
        model.contextWindow,
        config.autoCompactThresholdRatio,
      ) ?? null;
    const thinkingLevels = getSupportedThinkingLevels(model);
    const report = {
      model: target,
      api: model.api,
      input: model.input,
      thinkingLevels,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxTokens,
      profile: config.profile,
      primerProfile,
      compactAtTokens,
      role: role.name,
      namespaces: role.allowedNamespaces,
      workspaceReadOnly: role.workspaceReadOnly,
      estimatedPromptTokens: totalTokens,
      sections,
    };
    return result(
      report,
      [
        target,
        `Protocol: ${model.api} | Input: ${model.input.join(", ")} | Thinking: ${thinkingLevels.join(", ")}`,
        `Context: ${model.contextWindow} tokens | Max output: ${model.maxTokens} tokens`,
        `Startup primer: ${primerProfile} | REPL execution: ${config.profile} | Auto-compact: ${compactAtTokens ?? "harness default"}`,
        `Role: ${role.name} (${role.workspaceReadOnly ? "read-only" : "workspace writes allowed"}) | Namespaces: ${role.allowedNamespaces.join(", ")}`,
        `Estimated base prompt: ${totalTokens} tokens (excludes conversation history and tool schemas)`,
        ...sections.map((s) => `  ${s.name}: ${s.tokens}`),
      ].join("\n"),
    );
  } catch (error) {
    // JSON parsing failures can quote fragments of a local configuration file.
    if (
      error instanceof SyntaxError ||
      (error instanceof Error && error.name === "ManifestValidationError")
    )
      return failure(
        "Invalid local configuration. Check the harness manifest and provider JSON files.",
      );
    return failure(
      error instanceof Error ? error.message : "Model command failed.",
    );
  }
}
