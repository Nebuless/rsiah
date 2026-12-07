import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  openSqliteHarness,
} from "@harsi/core";
import { runCli, runReplay } from "@harsi/cli";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "harsi-test@example.com"], {
    cwd: dir,
  });
  await execFileAsync("git", ["config", "user.name", "Harsi Test"], {
    cwd: dir,
  });
  await writeFile(path.join(dir, "target.txt"), "original\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: dir });
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("harsi replay & CLI help", () => {
  it("documents doctor [--fix] [--engram-url <url>] and replay <convId> --from <entryId> in help output", async () => {
    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("doctor");
    expect(help.stdout).toContain("--fix");
    expect(help.stdout).toContain("--engram-url");
    expect(help.stdout).toContain("replay <convId> --from <entryId>");
  });

  it("supports --dry-run via CLI and live fauxProvider replay inside an isolated Git worktree with cleanup", async () => {
    const piHome = await makeTempDir("harsi-replay-home-");
    const workspaceDir = await makeTempDir("harsi-replay-ws-");
    await bootstrapHarsiHome(piHome);
    await initGitRepo(workspaceDir);

    const sessionsDir = path.join(piHome, "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const sessionDbPath = path.join(sessionsDir, "harsi.sqlite");

    const faux = fauxProvider({
      models: [
        { id: "faux-primary", name: "Faux Primary" },
        { id: "faux-alt", name: "Faux Alt" },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxText("Initial checkpoint answer")]),
      fauxAssistantMessage([fauxText("Second answer")]),
    ]);

    const registry = createRegistry();
    const { harness } = await openSqliteHarness(
      sessionDbPath,
      { models, registry },
      BACKGROUND_CONTEXT,
    );

    let convId: string;
    let firstEntryId: string;
    try {
      const conv = await harness.root(BACKGROUND_CONTEXT);
      await conv.configure(
        {
          model: { provider: faux.provider.id, modelId: "faux-primary" },
          cwd: workspaceDir,
        },
        BACKGROUND_CONTEXT,
      );
      await conv.submit(
        {
          type: "input",
          content: [{ type: "text", text: "Step 1 task" }],
        },
        BACKGROUND_CONTEXT,
      );
      await conv.waitForIdle(BACKGROUND_CONTEXT);

      await conv.submit(
        {
          type: "input",
          content: [{ type: "text", text: "Step 2 task" }],
        },
        BACKGROUND_CONTEXT,
      );
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await harness.waitForIdle(BACKGROUND_CONTEXT);

      const entries = await conv.entries(
        { order: "ascending" },
        20,
        undefined,
        BACKGROUND_CONTEXT,
      );
      expect(entries.items.length).toBeGreaterThanOrEqual(2);
      convId = String(conv.id);
      firstEntryId = String(entries.items[0]!.id);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }

    // 1. CLI --dry-run resolves alias `fast` -> `anthropic/claude-haiku-4-5` and role `scout`
    const dryCli = await runCli([
      "replay",
      convId,
      "--from",
      firstEntryId,
      "--model",
      "fast",
      "--role",
      "scout",
      "--dry-run",
      "--pi-home",
      piHome,
      "--workspace",
      workspaceDir,
      "--session-db",
      sessionDbPath,
      "--json",
    ]);
    expect(dryCli.exitCode).toBe(0);
    const dryParsed = JSON.parse(dryCli.stdout) as {
      ok: boolean;
      dryRun: boolean;
      resolvedModel: { resolvedTarget: string };
      resolvedRole: string;
      cleanedUp: boolean;
      contextEntryCount: number;
    };
    expect(dryParsed.ok).toBe(true);
    expect(dryParsed.dryRun).toBe(true);
    expect(dryParsed.resolvedModel.resolvedTarget).toBe(
      "anthropic/claude-haiku-4-5",
    );
    expect(dryParsed.resolvedRole).toBe("scout");
    expect(dryParsed.cleanedUp).toBe(true);
    expect(dryParsed.contextEntryCount).toBe(1);

    // 2. Live replay with fauxProvider modifying file inside isolated worktree only
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("write", {
            path: "target.txt",
            content: "mutated-in-replay-worktree\n",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Replayed from entry in worktree.")]),
    ]);

    const liveRes = await runReplay({
      convId,
      fromEntryId: firstEntryId,
      model: `${faux.provider.id}/faux-alt`,
      role: "developer",
      piHome,
      workspaceDir,
      sessionDbPath,
      models,
      prompt: "Replay and edit target.txt safely",
    });

    expect(liveRes.ok).toBe(true);
    expect(liveRes.dryRun).toBe(false);
    expect(liveRes.forkedConvId).toBeTruthy();
    expect(liveRes.cleanedUp).toBe(true);
    expect(liveRes.resolvedRole).toBe("developer");
    expect(liveRes.resolvedModel?.resolvedTarget).toBe(
      `${faux.provider.id}/faux-alt`,
    );
    expect(liveRes.finalAnswerText).toBe("Replayed from entry in worktree.");

    // Worktree cleaned up and original workspace untouched
    expect(existsSync(liveRes.worktreePath)).toBe(false);
    expect(existsSync(path.join(workspaceDir, ".pi"))).toBe(false);
    expect(await readFile(path.join(workspaceDir, "target.txt"), "utf8")).toBe(
      "original\n",
    );
  }, 30_000);
});
