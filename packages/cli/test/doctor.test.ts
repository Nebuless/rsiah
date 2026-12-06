import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrapHarsiHome, pinTier3Digests } from "@harsi/core";
import { runCli, runDoctor } from "@harsi/cli";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("harsi doctor [--fix]", () => {
  it("reports non-zero exit code on uninitialized piHome, repairs missing harness/venv/permissions with --fix, and then exits 0", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-doc-"));
    tempDirs.push(piHome);

    // 1. Fresh empty piHome fails doctor with exitCode 1.
    const initialReport = await runDoctor({ piHome });
    expect(initialReport.exitCode).toBe(1);
    expect(initialReport.ok).toBe(false);
    expect(initialReport.checks).toHaveLength(8);
    expect(
      initialReport.checks.find((c) => c.id === "harness_git")?.status,
    ).toBe("fail");
    expect(
      initialReport.checks.find((c) => c.id === "python_venv")?.status,
    ).toBe("fail");

    // 2. Run --fix via CLI entrypoint and check repaired exitCode 0.
    const fixCli = await runCli([
      "doctor",
      "--fix",
      "--json",
      "--pi-home",
      piHome,
    ]);
    expect(fixCli.exitCode).toBe(0);
    const fixedParsed = JSON.parse(fixCli.stdout) as {
      ok: boolean;
      exitCode: number;
      fixApplied: boolean;
      checks: Array<{ id: string; status: string; fixed: boolean }>;
    };
    expect(fixedParsed.ok).toBe(true);
    expect(fixedParsed.exitCode).toBe(0);
    expect(fixedParsed.fixApplied).toBe(true);
    expect(fixedParsed.checks).toHaveLength(8);
    expect(
      fixedParsed.checks.find((c) => c.id === "os_sandbox")?.status,
    ).toBe("pass");
    expect(
      fixedParsed.checks.find((c) => c.id === "harness_git")?.fixed,
    ).toBe(true);
    expect(
      fixedParsed.checks.find((c) => c.id === "python_venv")?.fixed,
    ).toBe(true);

    // 3. Degrade credential file permissions to 0644 -> doctor detects fail; --fix restores 0600.
    const authJson = path.join(piHome, "credentials", "auth.json");
    await writeFile(authJson, "{}", "utf8");
    await chmod(authJson, 0o644);
    const permFail = await runDoctor({ piHome });
    expect(permFail.exitCode).toBe(1);
    expect(permFail.checks.find((c) => c.id === "credentials_split")?.status).toBe(
      "fail",
    );

    const permFixed = await runDoctor({ piHome, fix: true });
    expect(permFixed.exitCode).toBe(0);
    expect(
      permFixed.checks.find((c) => c.id === "credentials_split")?.fixed,
    ).toBe(true);
  }, 30_000);

  it("detects Tier-3 tamper, leaked secret in better-custom config, and invalid role frontmatter", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-doc-fail-"));
    tempDirs.push(piHome);

    const { harnessDir } = await bootstrapHarsiHome(piHome);
    const pin = await pinTier3Digests(harnessDir);

    // Tamper prompt/core.md.
    await writeFile(
      path.join(harnessDir, "prompt", "core.md"),
      "# Tampered\n",
      "utf8",
    );

    // Write invalid role frontmatter.
    await writeFile(
      path.join(harnessDir, "roles", "bad.md"),
      "---\ndescription: missing name\n---\n# Bad\n",
      "utf8",
    );

    // Leak an apiKey field into non-secret custom-providers.json.
    const bcDir = path.join(harnessDir, "providers", "better-custom");
    await mkdir(bcDir, { recursive: true });
    await writeFile(
      path.join(bcDir, "custom-providers.json"),
      JSON.stringify({
        version: 1,
        providers: [
          {
            slug: "bad",
            name: "Bad",
            protocol: "openai-completions",
            baseUrl: "http://127.0.0.1:8080/v1",
            authMode: "bearer",
            apiKey: "leaked-secret",
            models: [],
          },
        ],
      }),
      "utf8",
    );

    const report = await runDoctor({
      piHome,
      expectedTier3Pin: pin,
      noSandbox: true,
    });
    expect(report.exitCode).toBe(1);
    expect(report.checks.find((c) => c.id === "tier3_integrity")?.status).toBe(
      "fail",
    );
    expect(report.checks.find((c) => c.id === "roles_lint")?.status).toBe(
      "fail",
    );
    expect(
      report.checks.find((c) => c.id === "credentials_split")?.status,
    ).toBe("fail");
    expect(report.checks.find((c) => c.id === "os_sandbox")?.status).toBe(
      "warn",
    );
  });
});
