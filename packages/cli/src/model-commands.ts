import path from "node:path";
import { parseArgs } from "node:util";
import {
  bootstrapHarsiHome,
  isModelProfile,
  DEFAULT_HARNESS_MANIFEST,
  getSupportedThinkingLevels,
  loadHarnessManifest,
  type ConversationId,
} from "@harsi/core";
import {
  checkModelToolCall,
  createHarsiModels,
  inspectBuiltinProviderCredentials,
  resolveOrRegisterModel,
  syncBuiltinProviderModels,
  writeFileAtomic,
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
  "  harsi models list [--provider <id>] [--search <text>] [--verbose] [--pi-home <dir>] [--json]",
  "  harsi models inspect <alias|provider/model> [--role <name>] [--profile <small|frontier>] [--workspace <dir>] [--pi-home <dir>] [--json]",
  "  harsi models check <alias|provider/model> [--pi-home <dir>] [--json]  (live; may incur charges)",
  "  harsi models sync [synthetic|openrouter|all] [--pi-home <dir>] [--json]",
  "  harsi models set-default <alias|provider/model> [--pi-home <dir>] [--json]",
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
    if (
      action !== "list" &&
      action !== "inspect" &&
      action !== "check" &&
      action !== "sync" &&
      action !== "set-default"
    )
      return failure(usage);
    const string = { type: "string" } as const;
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        "pi-home": string,
        json: { type: "boolean" },
        verbose: { type: "boolean", short: "v" },
        provider: string,
        search: string,
        role: string,
        workspace: string,
        profile: string,
      },
    });
    if (
      (action !== "list" &&
        (values.provider !== undefined ||
          values.search !== undefined ||
          values.verbose !== undefined)) ||
      (action !== "inspect" &&
        (values.role !== undefined ||
          values.workspace !== undefined ||
          values.profile !== undefined))
    )
      return failure(usage);

    const expectedPositionals =
      action === "list"
        ? { min: 0, max: 0 }
        : action === "sync"
          ? { min: 0, max: 1 }
          : { min: 1, max: 1 };
    if (
      positionals.length < expectedPositionals.min ||
      positionals.length > expectedPositionals.max ||
      positionals.some((p) => !p.trim())
    )
      return failure(usage);

    const result = (data: unknown, text: string, ok = true): CliRunResult => ({
      exitCode: ok ? 0 : 1,
      stderr: "",
      stdout: `${values.json ? JSON.stringify(data, null, 2) : text}\n`,
    });
    const piHome = resolveDefaultPiHome(values["pi-home"]);

    if (action === "sync") {
      const target = (positionals[0] ?? "all").trim().toLowerCase();
      if (target !== "all" && target !== "synthetic" && target !== "openrouter") {
        return failure(
          `Unsupported sync provider '${target}'. Expected: synthetic, openrouter, or all.`,
        );
      }
      const providersToSync: readonly ("synthetic" | "openrouter")[] =
        target === "all" ? ["synthetic", "openrouter"] : [target];
      const synced = [];
      for (const providerId of providersToSync) {
        const res = await syncBuiltinProviderModels(piHome, providerId);
        synced.push(res);
      }
      const lines = synced.map(
        (s) => `${s.providerId}: synced ${s.modelCount} model(s)`,
      );
      return result({ synced }, lines.join("\n"));
    }

    const { models, credentials } = await createHarsiModels({ piHome });
    if (action === "list") {
      if (values.provider && !models.getProvider(values.provider))
        return failure(`Unknown provider: ${values.provider}`);
      const search = values.search?.toLowerCase() ?? "";
      const matched = models
        .getModels(values.provider)
        .filter((m) =>
          `${m.provider}/${m.id}`.toLowerCase().includes(search),
        )
        .sort((a, b) =>
          `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`),
        );

      if (!values.verbose) {
        const ids = matched.map((m) => `${m.provider}/${m.id}`);
        return result(
          { models: ids },
          ids.join("\n") || "No matching chat models.",
        );
      }

      const manifest = await readManifest(piHome);
      const credStatuses = await inspectBuiltinProviderCredentials(credentials);
      const readyProviders = new Set(
        credStatuses.filter((s) => s.configured).map((s) => s.providerId as string),
      );
      const detailed = matched.map((m) => {
        const profile = resolveModelProfile(m, manifest).profile;
        const ready = readyProviders.has(m.provider);
        return {
          id: `${m.provider}/${m.id}`,
          provider: m.provider,
          ready,
          profile,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxTokens,
          reasoning: m.reasoning,
          cost: m.cost,
        };
      });
      const lines = detailed.map((d) => {
        const authTag = d.ready ? "ready" : "no-key";
        const ctxK = `${Math.round(d.contextWindow / 1000)}k`;
        const price =
          d.cost.input > 0 || d.cost.output > 0
            ? `$${d.cost.input}/$${d.cost.output}`
            : "n/a";
        return `${d.id}  [${authTag}]  ${d.profile}  ctx:${ctxK}  in/out:${price}${d.reasoning ? "  reasoning" : ""}`;
      });
      return result(
        { models: detailed },
        lines.join("\n") || "No matching chat models.",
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

    if (action === "set-default") {
      const boot = await bootstrapHarsiHome(piHome);
      const currentManifest = await loadHarnessManifest(boot.harnessDir);
      const updated = {
        ...currentManifest,
        defaultModel: target,
      };
      const manifestPath = path.join(boot.harnessDir, "manifest.json");
      await writeFileAtomic(
        manifestPath,
        `${JSON.stringify(updated, null, 2)}\n`,
        0o644,
      );
      return result(
        { defaultModel: target, manifestPath },
        `Default model set to ${target}.`,
      );
    }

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
