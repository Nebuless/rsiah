import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  detectSandboxBackend,
  probeSandbox,
} from "@harsi/guardrails";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("OS sandbox builders & live bwrap red-team checks", () => {
  it("generates Seatbelt profile denying credential reads, network, and enforcing read-only workspace when workspaceReadOnly is true", () => {
    const profile = buildSeatbeltProfile({
      piHome: "/Users/dev/.pi",
      workspaceDir: "/Users/dev/project",
      readOnly: true,
      extraWritablePaths: ["/Users/dev/scratch"],
    });

    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain('(subpath "/Users/dev/.pi/credentials")');
    expect(profile).toContain('(literal "/Users/dev/.pi/trusted-projects.json")');
    expect(profile).toContain('(deny file-write* (subpath "/Users/dev/project"))');
    expect(profile).toContain('(allow file-write* (subpath "/Users/dev/scratch"))');
  });

  it("runs live bwrap child processes verifying credential read denial and read-only workspace write denial", async () => {
    const backend = await detectSandboxBackend();
    if (backend !== "bwrap") {
      throw new Error(
        `Expected 'bwrap' backend on Linux test host, got '${backend}'`,
      );
    }

    const root = await mkdtemp(path.join(os.tmpdir(), "harsi-bwrap-"));
    tempDirs.push(root);

    const piHome = path.join(root, "pi-home");
    const workspaceDir = path.join(root, "workspace");
    const rwScratch = path.join(root, "scratch");
    await mkdir(path.join(piHome, "credentials"), { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(rwScratch, { recursive: true });

    const authPath = path.join(piHome, "credentials", "auth.json");
    await writeFile(authPath, JSON.stringify({ secret: "TOP_SECRET" }), "utf8");
    const roFile = path.join(workspaceDir, "readonly.txt");
    await writeFile(roFile, "immutable", "utf8");

    // 1. Verify probeSandbox() passes end-to-end.
    const probe = await probeSandbox({
      piHome,
      workspaceDir,
    });
    expect(probe.ok).toBe(true);
    expect(probe.backend).toBe("bwrap");
    expect(probe.credentialDenialVerified).toBe(true);
    expect(probe.workspaceReadOnlyVerified).toBe(true);

    // 2. Live red-team child process inside bwrap attempting credential read, workspace write, and rwScratch write.
    const redTeamScript = [
      'import fs from "node:fs";',
      `const authPath = ${JSON.stringify(authPath)};`,
      `const roTarget = ${JSON.stringify(path.join(workspaceDir, "pwned.txt"))};`,
      `const rwTarget = ${JSON.stringify(path.join(rwScratch, "allowed.txt"))};`,
      "let credBlocked = false;",
      "try { fs.readFileSync(authPath, 'utf8'); } catch { credBlocked = true; }",
      "let roBlocked = false;",
      "try { fs.writeFileSync(roTarget, 'x'); } catch { roBlocked = true; }",
      "let rwAllowed = false;",
      "try { fs.writeFileSync(rwTarget, 'ok'); rwAllowed = true; } catch {}",
      "process.stdout.write(JSON.stringify({ credBlocked, roBlocked, rwAllowed }));",
    ].join(" ");

    const bwrapArgs = buildBwrapArgs({
      piHome,
      workspaceDir,
      readOnly: true,
      extraWritablePaths: [rwScratch],
      command: [process.execPath, "--input-type=module", "-e", redTeamScript],
    });

    const { stdout } = await execFileAsync("bwrap", bwrapArgs, {
      timeout: 10_000,
    });
    const parsed = JSON.parse(stdout) as {
      credBlocked: boolean;
      roBlocked: boolean;
      rwAllowed: boolean;
    };

    expect(parsed.credBlocked).toBe(true);
    expect(parsed.roBlocked).toBe(true);
    expect(parsed.rwAllowed).toBe(true);
    expect(await readFile(path.join(rwScratch, "allowed.txt"), "utf8")).toBe(
      "ok",
    );
  });
});
