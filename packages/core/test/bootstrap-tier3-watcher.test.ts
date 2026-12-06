import { execFile } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  bootstrapHarsiHome,
  classifyModelProfile,
  HARSI_SEED_TAG,
  loadHarnessManifest,
  pinTier3Digests,
  Tier3IntegrityError,
  verifyTier3Digests,
  watchHarnessDirectory,
} from "@harsi/core";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("bootstrap, manifest, Tier-3 SHA-256 pinning, and debounced watcher", () => {
  it("bootstraps <piHome> layout, Git repo, v1.0.0-seed tag, manifest validation, and Tier-3 tamper checks", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-boot-"));
    tempDirs.push(piHome);

    const result = await bootstrapHarsiHome(piHome);
    expect(result.seedTagCreated).toBe(true);
    expect(result.gitInitialized).toBe(true);

    const credStat = await stat(result.credentialsDir);
    const runStat = await stat(result.runDir);
    expect(credStat.mode & 0o777).toBe(0o700);
    expect(runStat.mode & 0o777).toBe(0o700);

    const { stdout: tagOut } = await execFileAsync(
      "git",
      ["tag", "--list", HARSI_SEED_TAG],
      { cwd: result.harnessDir },
    );
    expect(tagOut.trim()).toBe(HARSI_SEED_TAG);

    const manifest = await loadHarnessManifest(result.harnessDir);
    expect(manifest.defaultModel).toBeTruthy();
    expect(manifest.aliases.fast).toBeTruthy();
    expect(manifest.aliases.coder).toBeTruthy();
    expect(manifest.aliases.reviewer).toBeTruthy();
    expect(manifest.aliases.oracle).toBeTruthy();
    expect(manifest.aliases.optimizer).toBeTruthy();
    expect(manifest.aliases["local-small"]).toBeTruthy();

    expect(classifyModelProfile("custom.local/qwen2.5-coder", manifest)).toBe(
      "small",
    );
    expect(classifyModelProfile("anthropic/claude-haiku-4-5", manifest)).toBe(
      "small",
    );
    expect(classifyModelProfile("anthropic/claude-sonnet-4-5", manifest)).toBe(
      "frontier",
    );

    const pin = await pinTier3Digests(
      result.harnessDir,
      manifest.rsiGatePaths ?? [],
    );
    expect(Object.isFrozen(pin)).toBe(true);
    expect(Object.isFrozen(pin.digests)).toBe(true);

    // Clean verification passes.
    await expect(verifyTier3Digests(pin)).resolves.toBeUndefined();

    // Tamper prompt/core.md -> must throw Tier3IntegrityError.
    const corePromptPath = path.join(result.harnessDir, "prompt", "core.md");
    const originalPrompt = await readFile(corePromptPath, "utf8");
    await writeFile(corePromptPath, `${originalPrompt}\n<!-- tampered -->\n`, "utf8");

    await expect(verifyTier3Digests(pin)).rejects.toThrow(Tier3IntegrityError);

    // Restore and test missing file detection.
    await writeFile(corePromptPath, originalPrompt, "utf8");
    await expect(verifyTier3Digests(pin)).resolves.toBeUndefined();

    await rm(path.join(result.harnessDir, "guardrails", "STANDING.md"));
    await expect(verifyTier3Digests(pin)).rejects.toThrow(Tier3IntegrityError);

    // Ensure idempotent bootstrap restores missing files and repairs permissions.
    await chmod(result.credentialsDir, 0o755);
    await bootstrapHarsiHome(piHome);
    const repairedStat = await stat(result.credentialsDir);
    expect(repairedStat.mode & 0o777).toBe(0o700);
  });

  it("debounces reload events at 200ms and blocks reload on Tier-3 tamper", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-watch-"));
    tempDirs.push(piHome);

    const { harnessDir } = await bootstrapHarsiHome(piHome);
    const pin = await pinTier3Digests(harnessDir);

    const reloads: Array<{ paths: readonly string[]; timestamp: number }> = [];
    const tampers: Tier3IntegrityError[] = [];

    const watcher = await watchHarnessDirectory({
      harnessDir,
      pin,
      debounceMs: 200,
      mode: "polling",
      onReload: (event) => {
        reloads.push(event);
      },
      onTamper: (error) => {
        tampers.push(error);
      },
    });

    try {
      // Rapid Tier-1 edits to roles/default.md should coalesce into a reload.
      const defaultRolePath = path.join(harnessDir, "roles", "default.md");
      const baseRole = await readFile(defaultRolePath, "utf8");
      await writeFile(defaultRolePath, `${baseRole}\n- Tip 1\n`, "utf8");
      await new Promise((r) => setTimeout(r, 50));
      await writeFile(defaultRolePath, `${baseRole}\n- Tip 1\n- Tip 2\n`, "utf8");

      await viWaitFor(() => reloads.length >= 1, 5000);
      expect(tampers).toHaveLength(0);
      const reloadCountBeforeTamper = reloads.length;

      // Tamper Tier-3 prompt/core.md -> onTamper must fire and reload must be blocked.
      const corePromptPath = path.join(harnessDir, "prompt", "core.md");
      await writeFile(corePromptPath, "# Tampered core prompt\n", "utf8");

      await viWaitFor(() => tampers.length >= 1, 5000);
      expect(tampers[0]).toBeInstanceOf(Tier3IntegrityError);
      expect(reloads.length).toBe(reloadCountBeforeTamper);
    } finally {
      await watcher.stop();
    }
  }, 15_000);
});

async function viWaitFor(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}
