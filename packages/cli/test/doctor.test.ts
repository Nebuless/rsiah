import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
    expect(initialReport.checks).toHaveLength(9);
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
    expect(fixedParsed.checks).toHaveLength(9);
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

  it("fails credentials_split with exit code 1 when auth.json has 0600 permissions but corrupted JSON", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-doc-bad-auth-"));
    tempDirs.push(piHome);

    const repaired = await runDoctor({ piHome, fix: true, noSandbox: true });
    expect(repaired.exitCode).toBe(0);
    expect(
      repaired.checks.find((c) => c.id === "credentials_split")?.status,
    ).toBe("pass");

    const authJsonPath = path.join(piHome, "credentials", "auth.json");
    await writeFile(authJsonPath, "{corrupted-json", "utf8");
    await chmod(authJsonPath, 0o600);

    const corruptedReport = await runDoctor({ piHome, noSandbox: true });
    expect(corruptedReport.exitCode).toBe(1);
    expect(corruptedReport.ok).toBe(false);
    const credsCheck = corruptedReport.checks.find(
      (c) => c.id === "credentials_split",
    );
    expect(credsCheck?.status).toBe("fail");
    expect(credsCheck?.message).toContain("auth.json");

    // Restore valid auth.json and verify non-object JSON in custom-providers-auth.json also fails.
    await writeFile(authJsonPath, "{}\n", "utf8");
    await chmod(authJsonPath, 0o600);
    const customAuthPath = path.join(
      piHome,
      "credentials",
      "custom-providers-auth.json",
    );
    await writeFile(customAuthPath, "[]", "utf8");
    await chmod(customAuthPath, 0o600);

    const customArrayReport = await runDoctor({ piHome, noSandbox: true });
    expect(customArrayReport.exitCode).toBe(1);
    const customCredsCheck = customArrayReport.checks.find(
      (c) => c.id === "credentials_split",
    );
    expect(customCredsCheck?.status).toBe("fail");
    expect(customCredsCheck?.message).toContain("custom-providers-auth.json");
  }, 30_000);

  it("verifies Engram HTTP GET /compatibility >= 3.7.2 via engramUrl and CLI --engram-url", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-doc-engram-"));
    tempDirs.push(piHome);

    // Bootstrap first so other checks pass cleanly.
    const fixed = await runDoctor({ piHome, fix: true, noSandbox: true });
    expect(fixed.exitCode).toBe(0);

    let servedVersion = "3.7.2";
    const server = createServer((req, res) => {
      if (req.url === "/compatibility") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: servedVersion }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address() as AddressInfo;
    const engramUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const okReport = await runDoctor({
        piHome,
        noSandbox: true,
        engramUrl,
      });
      const okCheck = okReport.checks.find((c) => c.id === "engram_fts5");
      expect(okCheck?.status).toBe("pass");
      expect(okCheck?.message).toContain("3.7.2");

      servedVersion = "3.7.1";
      const cliOld = await runCli([
        "doctor",
        "--json",
        "--no-sandbox",
        "--pi-home",
        piHome,
        "--engram-url",
        engramUrl,
      ]);
      expect(cliOld.exitCode).toBe(0);
      const parsedOld = JSON.parse(cliOld.stdout) as {
        checks: Array<{ id: string; status: string; message: string }>;
      };
      const oldCheck = parsedOld.checks.find((c) => c.id === "engram_fts5");
      expect(oldCheck?.status).toBe("warn");
      expect(oldCheck?.message).toContain("3.7.1");
      expect(oldCheck?.message).toContain("SQLite FTS5 local fallback");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  }, 30_000);
});
