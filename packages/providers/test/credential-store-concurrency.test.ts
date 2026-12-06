import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FileCredentialStore } from "@harsi/providers";

const execFileAsync = promisify(execFile);
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../../..");
const PROVIDERS_DIST = path.join(REPO_ROOT, "packages/providers/dist/index.js");

const tempDirs: string[] = [];

beforeAll(async () => {
  if (!existsSync(PROVIDERS_DIST)) {
    await execFileAsync("npm", ["run", "build"], { cwd: REPO_ROOT });
  }
});

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("FileCredentialStore concurrency & single-flight OAuth refresh", () => {
  it("handles 8 real concurrent child processes racing writes and refreshes on auth.json without corruption and enforces 0600 mode", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-cred-proc-"));
    tempDirs.push(piHome);

    const store = new FileCredentialStore(piHome);
    await store.modify("openai-codex", async () => ({
      type: "oauth",
      access: "stale-access-token",
      refresh: "refresh-token-v0",
      expires: Date.now() + 1000, // within 60s refresh skew
    }));

    const moduleUrl = pathToFileURL(PROVIDERS_DIST).href;
    const workerScript = `
      import { FileCredentialStore } from ${JSON.stringify(moduleUrl)};
      const workerId = Number(process.env.WORKER_ID);
      const piHome = process.env.PI_HOME;
      const store = new FileCredentialStore(piHome);

      // Race an API key write for this worker's unique provider.
      await store.modify("worker-" + workerId, async () => ({
        type: "api_key",
        key: "key-from-worker-" + workerId,
      }));

      // Also race OAuth refresh on shared openai-codex record.
      const result = await store.refreshWithLock("openai-codex", async () => {
        await new Promise((r) => setTimeout(r, 40));
        return {
          type: "oauth",
          access: "fresh-access-" + workerId,
          refresh: "fresh-refresh-" + workerId,
          expires: Date.now() + 3_600_000,
        };
      });
      process.stdout.write(
        JSON.stringify({
          workerId,
          refreshed: result.refreshed,
          expires: result.credential.expires,
        }),
      );
    `;

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        execFileAsync(process.execPath, ["--input-type=module", "-e", workerScript], {
          env: {
            ...process.env,
            WORKER_ID: String(idx),
            PI_HOME: piHome,
          },
          timeout: 30_000,
        }),
      ),
    );

    expect(results).toHaveLength(8);
    const workerOutputs = results.map(
      (res) =>
        JSON.parse(res.stdout) as {
          workerId: number;
          refreshed: boolean;
          expires: number;
        },
    );
    const refreshedWorkers = workerOutputs.filter((w) => w.refreshed === true);
    expect(refreshedWorkers).toHaveLength(1);
    for (const worker of workerOutputs) {
      expect(worker.expires).toBeGreaterThan(Date.now() + 300_000);
    }

    const authPath = store.filePath;
    const fileStat = await stat(authPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const rawJson = await readFile(authPath, "utf8");
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    for (let i = 0; i < 8; i += 1) {
      expect(parsed[`worker-${i}`]).toEqual({
        type: "api_key",
        key: `key-from-worker-${i}`,
      });
    }

    const finalOauth = await store.read("openai-codex");
    expect(finalOauth?.type).toBe("oauth");
    if (finalOauth?.type === "oauth") {
      expect(finalOauth.expires).toBeGreaterThan(Date.now() + 300_000);
      expect(finalOauth.access).toMatch(/^fresh-access-\d+$/);
    }
  }, 30_000);

  it("performs single-flight OAuth refresh across 8 concurrent in-process callers via double-checked locking", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-cred-sf-"));
    tempDirs.push(piHome);

    const store = new FileCredentialStore(piHome);
    await store.modify("anthropic", async () => ({
      type: "oauth",
      access: "expiring-soon",
      refresh: "refresh-1",
      expires: Date.now() + 5000, // within 60s skew
    }));

    let refreshCallCount = 0;
    const settled = await Promise.all(
      Array.from({ length: 8 }, () =>
        store.refreshWithLock("anthropic", async (current) => {
          refreshCallCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 60));
          return {
            type: "oauth",
            access: `refreshed-${refreshCallCount}`,
            refresh: current?.type === "oauth" ? current.refresh : "refresh-next",
            expires: Date.now() + 3_600_000,
          };
        }),
      ),
    );

    expect(refreshCallCount).toBe(1);
    for (const result of settled) {
      expect(result.credential.type).toBe("oauth");
      expect(result.credential.access).toBe("refreshed-1");
    }
  });
});
