import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  BACKGROUND_CONTEXT,
  type ConversationId,
  createCodingTools,
  createRegistry,
  DEFAULT_HARNESS_MANIFEST,
  defineExtension,
  type EntryId,
  type Extension,
  type HarnessManifest,
  loadHarnessManifest,
  type Models,
  openSqliteHarness,
  type ToolRegistration,
} from "@harsi/core";
import {
  createHarsiModels,
  resolveModelAlias,
} from "@harsi/providers";
import { resolveRole } from "@harsi/roles";
import { createWorkflowWorktree } from "@harsi/workflows";

const execFileAsync = promisify(execFile);

export interface ReplayOptions {
  readonly convId: string;
  readonly fromEntryId: string;
  readonly model?: string;
  readonly role?: string;
  readonly dryRun?: boolean;
  readonly piHome?: string;
  readonly workspaceDir?: string;
  readonly sessionDbPath?: string;
  readonly prompt?: string;
  readonly models?: Models;
  readonly extensions?: readonly Extension[];
  readonly tools?: readonly ToolRegistration[];
}

export interface ReplayResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly sourceConvId: string;
  readonly fromEntryId: string;
  readonly forkedConvId?: string;
  readonly resolvedModel?: {
    readonly requested: string;
    readonly resolvedTarget: string;
    readonly providerId: string;
    readonly modelId: string;
  };
  readonly resolvedRole?: string;
  readonly worktreePath: string;
  readonly cleanedUp: boolean;
  readonly contextEntryCount: number;
  readonly contextMessageCount: number;
  readonly replayedEntryCount: number;
  readonly finalAnswerText?: string;
}

function parsePositiveIntId(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${label} '${raw}': expected a positive integer`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid ${label} '${raw}': expected a positive integer`);
  }
  return num;
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: dir,
    });
    return true;
  } catch {
    return false;
  }
}

async function removeEmptyDirIfExists(dirPath: string): Promise<void> {
  try {
    await rmdir(dirPath);
  } catch {
    // Ignore ENOENT / ENOTEMPTY
  }
}

function extractAssistantText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (
      item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === "text" &&
      "text" in item &&
      typeof item.text === "string"
    ) {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

export async function runReplay(options: ReplayOptions): Promise<ReplayResult> {
  const convIdNum = parsePositiveIntId(options.convId, "conversation id");
  const entryIdNum = parsePositiveIntId(options.fromEntryId, "entry id");

  const piHome = path.resolve(
    options.piHome ?? process.env["HARSI_HOME"] ?? path.join(os.homedir(), ".harsi"),
  );
  const workspaceDir = path.resolve(options.workspaceDir ?? process.cwd());
  const sessionDbPath = path.resolve(
    options.sessionDbPath ?? path.join(piHome, "sessions", "harsi.sqlite"),
  );

  if (!existsSync(sessionDbPath)) {
    throw new Error(`Session database not found at '${sessionDbPath}'`);
  }

  const harnessDir = path.join(piHome, "harness");
  let manifest: HarnessManifest = DEFAULT_HARNESS_MANIFEST;
  if (existsSync(path.join(harnessDir, "manifest.json"))) {
    manifest = await loadHarnessManifest(harnessDir);
  }

  const resolvedModels =
    options.models ?? (await createHarsiModels({ piHome })).models;

  const resolvedRoleProfile = options.role
    ? (
        await resolveRole(options.role, {
          piHome,
          repoDir: workspaceDir,
        })
      ).role
    : undefined;
  if (options.role && !resolvedRoleProfile) {
    throw new Error(`Role '${options.role}' not found`);
  }

  const resolvedModelRef =
    options.model || resolvedRoleProfile?.model
      ? resolveModelAlias({
          ...(options.model ? { perCallModel: options.model } : {}),
          ...(resolvedRoleProfile?.model
            ? { roleFrontmatterModel: resolvedRoleProfile.model }
            : {}),
          manifest,
          models: resolvedModels,
        })
      : undefined;

  if (!(await isGitRepo(workspaceDir))) {
    throw new Error(
      `Replay workspace '${workspaceDir}' is not a Git repository`,
    );
  }

  const piDirExisted = existsSync(path.join(workspaceDir, ".pi"));
  const runId = `replay-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const worktree = await createWorkflowWorktree({
    repoDir: workspaceDir,
    runId,
    name: `conv-${convIdNum}`,
  });

  let cleanedUp = false;
  let harness:
    | Awaited<ReturnType<typeof openSqliteHarness>>["harness"]
    | undefined;

  try {
    const registry = createRegistry();
    if (options.tools) {
      registry.install(
        defineExtension({
          name: "harsi-replay-tools",
          tools: [...options.tools],
        }),
      );
    } else {
      registry.install(createCodingTools());
    }
    for (const ext of options.extensions ?? []) {
      registry.install(ext);
    }

    const opened = await openSqliteHarness(
      sessionDbPath,
      {
        models: resolvedModels,
        registry,
        env: () => worktree.env,
        ...(options.dryRun ? { readOnly: true } : {}),
      },
      BACKGROUND_CONTEXT,
    );
    harness = opened.harness;

    const conv = await harness.conversation(
      convIdNum as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (!conv) {
      throw new Error(
        `Conversation '${convIdNum}' not found in '${sessionDbPath}'`,
      );
    }

    const viewAt = await conv.context(BACKGROUND_CONTEXT, {
      at: entryIdNum as EntryId,
    });

    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        sourceConvId: String(convIdNum),
        fromEntryId: String(entryIdNum),
        ...(resolvedModelRef
          ? {
              resolvedModel: {
                requested: resolvedModelRef.requested,
                resolvedTarget: resolvedModelRef.resolvedTarget,
                providerId: resolvedModelRef.providerId,
                modelId: resolvedModelRef.modelId,
              },
            }
          : {}),
        ...(resolvedRoleProfile ? { resolvedRole: resolvedRoleProfile.name } : {}),
        worktreePath: worktree.worktreePath,
        cleanedUp: true,
        contextEntryCount: viewAt.entries.length,
        contextMessageCount: viewAt.messages.length,
        replayedEntryCount: 0,
      };
    }

    const forked = await conv.fork(
      entryIdNum as EntryId,
      {
        ownership: { kind: "ownerless" },
      },
      BACKGROUND_CONTEXT,
    );

    const sourceAgent = await forked.agent(BACKGROUND_CONTEXT);
    const nextInstructions = resolvedRoleProfile
      ? `${sourceAgent.instructions ?? ""}\n\n[Replay Role: ${resolvedRoleProfile.name}]\n${resolvedRoleProfile.body}`.trim()
      : sourceAgent.instructions;

    await forked.configure(
      {
        cwd: worktree.worktreePath,
        ...(resolvedModelRef
          ? {
              model: {
                provider: resolvedModelRef.providerId,
                modelId: resolvedModelRef.modelId,
              },
            }
          : {}),
        ...(nextInstructions !== undefined
          ? { instructions: nextInstructions }
          : {}),
      },
      BACKGROUND_CONTEXT,
    );

    const lastMessage = viewAt.messages[viewAt.messages.length - 1];
    if (options.prompt !== undefined) {
      await forked.submit(
        {
          type: "input",
          content: [{ type: "text", text: options.prompt }],
        },
        BACKGROUND_CONTEXT,
      );
    } else if (
      lastMessage &&
      (lastMessage.role === "user" || lastMessage.role === "toolResult")
    ) {
      await forked.submit({ type: "continue" }, BACKGROUND_CONTEXT);
    } else {
      await forked.submit(
        {
          type: "input",
          content: [{ type: "text", text: "Continue from this checkpoint." }],
        },
        BACKGROUND_CONTEXT,
      );
    }

    await forked.waitForIdle(BACKGROUND_CONTEXT);
    await harness.waitForIdle(BACKGROUND_CONTEXT);

    const afterEntries = await forked.entries(
      { order: "ascending" },
      200,
      undefined,
      BACKGROUND_CONTEXT,
    );

    let finalAnswerText: string | undefined;
    for (let i = afterEntries.items.length - 1; i >= 0; i -= 1) {
      const entry = afterEntries.items[i];
      if (!entry?.model) {
        continue;
      }
      for (let j = entry.model.length - 1; j >= 0; j -= 1) {
        const msg = entry.model[j];
        if (msg?.role === "assistant") {
          finalAnswerText = extractAssistantText(msg.content);
          break;
        }
      }
      if (finalAnswerText !== undefined) {
        break;
      }
    }

    return {
      ok: true,
      dryRun: false,
      sourceConvId: String(convIdNum),
      fromEntryId: String(entryIdNum),
      forkedConvId: String(forked.id),
      ...(resolvedModelRef
        ? {
            resolvedModel: {
              requested: resolvedModelRef.requested,
              resolvedTarget: resolvedModelRef.resolvedTarget,
              providerId: resolvedModelRef.providerId,
              modelId: resolvedModelRef.modelId,
            },
          }
        : {}),
      ...(resolvedRoleProfile ? { resolvedRole: resolvedRoleProfile.name } : {}),
      worktreePath: worktree.worktreePath,
      cleanedUp: true,
      contextEntryCount: viewAt.entries.length,
      contextMessageCount: viewAt.messages.length,
      replayedEntryCount: afterEntries.items.length,
      ...(finalAnswerText !== undefined ? { finalAnswerText } : {}),
    };
  } finally {
    if (harness) {
      await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
    }
    await worktree.cleanup();
    const runDir = path.dirname(worktree.worktreePath);
    const worktreesDir = path.dirname(runDir);
    const piDir = path.dirname(worktreesDir);
    await removeEmptyDirIfExists(runDir);
    await removeEmptyDirIfExists(worktreesDir);
    if (!piDirExisted) {
      await removeEmptyDirIfExists(piDir);
    }
    cleanedUp = true;
    void cleanedUp;
  }
}

export function formatReplayReport(result: ReplayResult): string {
  const lines = [
    `Replay ${result.dryRun ? "(dry-run) " : ""}${result.ok ? "OK" : "FAILED"}`,
    `Source: conv=${result.sourceConvId} fromEntry=${result.fromEntryId}`,
    ...(result.forkedConvId ? [`Forked conversation: ${result.forkedConvId}`] : []),
    ...(result.resolvedModel
      ? [
          `Model: ${result.resolvedModel.requested} -> ${result.resolvedModel.resolvedTarget}`,
        ]
      : []),
    ...(result.resolvedRole ? [`Role: ${result.resolvedRole}`] : []),
    `Worktree: ${result.worktreePath} (cleanedUp=${result.cleanedUp})`,
    `Context at entry: entries=${result.contextEntryCount}, messages=${result.contextMessageCount}`,
  ];
  if (!result.dryRun) {
    lines.push(`Replayed entries: ${result.replayedEntryCount}`);
    if (result.finalAnswerText) {
      lines.push(`Answer: ${result.finalAnswerText}`);
    }
  }
  return lines.join("\n");
}
