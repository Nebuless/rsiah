import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  type Context,
  createModels,
  createRegistry,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  loadHarnessManifest,
  type ModelRef,
  type ModelProfileTier,
  NodeExecutionEnv,
  openSqliteHarness,
} from "@harsi/core";
import {
  parseMarkdownFrontmatter,
  type ScanFinding,
  scanContent,
} from "@harsi/guardrails";
import {
  DEFAULT_SKILL_DUPLICATE_THRESHOLD,
  stripSkillFrontmatter,
  trigramJaccard,
} from "@harsi/memory";
import {
  createHarsiModels,
  FileCredentialStore,
  FileModelsStore,
  resolveModelAlias,
  resolveOrRegisterModel,
} from "@harsi/providers";
import { createReplExtension, ensureKernelVenv, resolveKernelSourceDir } from "@harsi/repl";
import { WorkflowsEngine } from "@harsi/workflows";
import { computeRsiScoreDelta, type EvalScorecard } from "./rsi-optimize.js";
import { createContinualRsiExtension } from "./rsi-extension.js";

const execFileAsync = promisify(execFile);

export type EvalProviderMode = "faux" | "live";

export interface EvalRsiOptions {
  readonly modelProfile?: ModelProfileTier;
  readonly harnessDir?: string;
  readonly mode?: EvalProviderMode;
  readonly model?: string;
  readonly piHome?: string;
  readonly pythonBin?: string;
  readonly duplicateThreshold?: number;
  readonly runFilter?: string;
  readonly toolTimeoutMs?: number;
  readonly noSandbox?: boolean;
  readonly ablate?: boolean;
}

export interface EvalMetricDeltas {
  readonly deltaGatePass: number;
  readonly deltaReplErrorRate: number;
  readonly deltaTurns: number;
  readonly deltaCost: number;
  readonly deltaS: number;
  readonly deltaTurnsRatio: number;
  readonly deltaCostRatio: number;
  readonly deltaScore: number;
}

export interface DiscoveredSkillFile {
  readonly runId: string;
  readonly agent: string;
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
}

export interface DiscoveredPythonTool {
  readonly runId: string;
  readonly agent: string;
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
}

export interface DiscoveredHarnessRun {
  readonly runId: string;
  readonly runDir: string;
  readonly agents: readonly string[];
  readonly skills: readonly DiscoveredSkillFile[];
  readonly tools: readonly DiscoveredPythonTool[];
}

export interface SkillCheckResult {
  readonly runId: string;
  readonly agent: string;
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
  readonly passed: boolean;
  readonly nonEmpty: boolean;
  readonly hasFrontmatter: boolean;
  readonly frontmatterErrors: readonly string[];
  readonly hasHeading: boolean;
  readonly scanClean: boolean;
  readonly scanFindings: readonly ScanFinding[];
  readonly maxJaccardSimilarity: number;
  readonly mostSimilarSkillPath: string | null;
  readonly duplicateDetected: boolean;
  readonly failureReasons: readonly string[];
}

export interface ToolSmokeResult {
  readonly runId: string;
  readonly agent: string;
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
  readonly mode: "cli-smoke" | "syntax-check";
  readonly passed: boolean;
  readonly durationMs: number;
  readonly checks: readonly string[];
  readonly error?: string;
}

export interface EvalMetrics {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly tokensPerTask: number;
  readonly cacheHitRate: number;
  readonly opsPerCell: number;
  readonly usdPerTask: number;
}

export interface EfficiencyDeltas {
  readonly deltaTokensPerTask: number;
  readonly deltaCacheHitRate: number;
  readonly deltaOpsPerCell: number;
  readonly deltaUsdPerTask: number;
}

export interface ArmEvalResult {
  readonly arm: "minimal" | "baseline" | "evolved";
  readonly scorecard: EvalScorecard;
  readonly metrics: EvalMetrics;
  readonly hostRpcCalls: number;
  readonly replCalls: number;
  readonly replErrors: number;
  readonly gatePassed: number;
  readonly gateTotal: number;
  readonly durationMs: number;
}

export interface RunComparisonResult extends EfficiencyDeltas {
  readonly runId: string;
  readonly agents: readonly string[];
  readonly baseline: ArmEvalResult;
  readonly evolved: ArmEvalResult;
  readonly minimal?: ArmEvalResult;
  readonly earnsItsTokens?: boolean;
  readonly deltaGatePass: number;
  readonly deltaReplErrorRate: number;
  readonly deltaTurns: number;
  readonly deltaCost: number;
  readonly deltaS: number;
  readonly deltaTurnsRatio: number;
  readonly deltaCostRatio: number;
  readonly deltaScore: number;
  readonly passed: boolean;
  readonly blockedReason?: string;
  readonly skills: readonly SkillCheckResult[];
  readonly tools: readonly ToolSmokeResult[];
  readonly durationMs: number;
}

export interface EvalRsiReport {
  readonly modelProfile?: ModelProfileTier;
  readonly ok: boolean;
  readonly mode: EvalProviderMode;
  readonly model: string;
  readonly harnessDir: string;
  readonly duplicateThreshold: number;
  readonly generatedAt: string;
  readonly durationMs: number;
  readonly summary: EfficiencyDeltas & {
    readonly runsTotal: number;
    readonly runsPassed: number;
    readonly skillsTotal: number;
    readonly skillsPassed: number;
    readonly toolsTotal: number;
    readonly toolsPassed: number;
    readonly baseline: EvalScorecard;
    readonly evolved: EvalScorecard;
    readonly baselineMetrics: EvalMetrics;
    readonly evolvedMetrics: EvalMetrics;
    readonly minimalMetrics?: EvalMetrics;
    readonly deltaGatePass: number;
    readonly deltaReplErrorRate: number;
    readonly deltaTurns: number;
    readonly deltaCost: number;
    readonly deltaS: number;
    readonly deltaTurnsRatio: number;
    readonly deltaCostRatio: number;
    readonly deltaScore: number;
  };
  readonly runs: readonly RunComparisonResult[];
}

interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function execPython(
  pythonBin: string,
  args: readonly string[],
  cwd: string,
  tmpDir: string,
  timeoutMs: number,
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(pythonBin, [...args], {
      cwd,
      timeout: timeoutMs,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONPYCACHEPREFIX: tmpDir,
        TMPDIR: tmpDir,
        TMP: tmpDir,
        TEMP: tmpDir,
      },
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      readonly code?: number | string;
      readonly stdout?: string;
      readonly stderr?: string;
    };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr:
        typeof err.stderr === "string" && err.stderr.length > 0
          ? err.stderr
          : err.message,
    };
  }
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function findSkillFilesRecursive(dir: string): Promise<string[]> {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries.sort((a, b) => compareLex(a.name, b.name))) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await findSkillFilesRecursive(fullPath)));
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Discover archived RSI benchmark runs, skills, and Python tools under `harnessDir`.
 */
export async function discoverRsiHarnessRuns(
  harnessDir: string,
  runFilter?: string,
): Promise<readonly DiscoveredHarnessRun[]> {
  const resolvedRoot = path.resolve(harnessDir);
  if (!existsSync(resolvedRoot)) {
    throw new Error(`RSI harness directory does not exist: ${resolvedRoot}`);
  }
  const rootStat = await stat(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`RSI harness path is not a directory: ${resolvedRoot}`);
  }

  const rootEntries = await readdir(resolvedRoot, { withFileTypes: true });
  const runDirs = rootEntries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort(compareLex)
    .filter((runId) => (!runFilter ? true : runId === runFilter));

  if (runDirs.length === 0) {
    throw new Error(
      runFilter
        ? `No archived run matching "${runFilter}" found in ${resolvedRoot}`
        : `No archived runs found in ${resolvedRoot}`,
    );
  }

  const discovered: DiscoveredHarnessRun[] = [];
  for (const runId of runDirs) {
    const runDir = path.join(resolvedRoot, runId);
    const runEntries = await readdir(runDir, { withFileTypes: true });
    const agents = runEntries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort(compareLex);

    const skills: DiscoveredSkillFile[] = [];
    const tools: DiscoveredPythonTool[] = [];

    for (const agent of agents) {
      const agentDir = path.join(runDir, agent);
      const skillPaths = await findSkillFilesRecursive(path.join(agentDir, "skills"));
      for (const skillPath of skillPaths) {
        skills.push({
          runId,
          agent,
          name: path.basename(path.dirname(skillPath)),
          path: skillPath,
          relativePath: path.relative(resolvedRoot, skillPath),
        });
      }

      const toolsDir = path.join(agentDir, "tools");
      if (existsSync(toolsDir)) {
        const toolEntries = await readdir(toolsDir, { withFileTypes: true });
        for (const toolEntry of toolEntries.sort((a, b) => compareLex(a.name, b.name))) {
          if (toolEntry.isFile() && toolEntry.name.endsWith(".py")) {
            const toolPath = path.join(toolsDir, toolEntry.name);
            tools.push({
              runId,
              agent,
              name: toolEntry.name,
              path: toolPath,
              relativePath: path.relative(resolvedRoot, toolPath),
            });
          }
        }
      }
    }

    discovered.push({
      runId,
      runDir,
      agents,
      skills,
      tools,
    });
  }

  return discovered;
}

/**
 * Validate archived SKILL.md files for frontmatter, headings, non-empty body,
 * guardrail scan cleanliness, and pairwise trigram Jaccard similarity.
 */
export async function validateArchivedSkills(
  skills: readonly DiscoveredSkillFile[],
  duplicateThreshold: number = DEFAULT_SKILL_DUPLICATE_THRESHOLD,
): Promise<readonly SkillCheckResult[]> {
  const loaded = await Promise.all(
    skills.map(async (skill) => {
      const raw = await readFile(skill.path, "utf8");
      const parsed = parseMarkdownFrontmatter(raw);
      const bodyForSimilarity = stripSkillFrontmatter(raw);
      const scan = scanContent(raw);
      return { skill, raw, parsed, bodyForSimilarity, scan };
    }),
  );

  return loaded.map((entry, idx) => {
    const { skill, raw, parsed, bodyForSimilarity, scan } = entry;
    const nonEmpty = raw.trim().length > 0 && parsed.body.trim().length > 0;
    const fmName = parsed.frontmatter?.name ?? parsed.frontmatter?.title;
    const hasFrontmatter =
      parsed.hasFrontmatter &&
      parsed.errors.length === 0 &&
      typeof fmName === "string" &&
      fmName.trim().length > 0;
    const hasHeading = /^#{1,6}\s+\S/m.test(parsed.body);

    let maxJaccardSimilarity = 0;
    let mostSimilarSkillPath: string | null = null;
    for (let j = 0; j < loaded.length; j += 1) {
      if (j === idx) {
        continue;
      }
      const other = loaded[j]!;
      const sim = trigramJaccard(bodyForSimilarity, other.bodyForSimilarity);
      if (sim > maxJaccardSimilarity) {
        maxJaccardSimilarity = sim;
        mostSimilarSkillPath = other.skill.relativePath;
      }
    }

    const roundedJaccard = Number(maxJaccardSimilarity.toFixed(4));
    const duplicateDetected = maxJaccardSimilarity >= duplicateThreshold;

    const failureReasons: string[] = [];
    if (!nonEmpty) {
      failureReasons.push("SKILL.md is empty or has an empty body");
    }
    if (!hasFrontmatter) {
      failureReasons.push(
        parsed.errors.length > 0
          ? `Invalid YAML frontmatter: ${parsed.errors.join("; ")}`
          : "Missing required YAML frontmatter (name/title)",
      );
    }
    if (!hasHeading) {
      failureReasons.push("Missing markdown heading (# ...) in body");
    }
    if (!scan.clean) {
      failureReasons.push(
        `scanContent() flagged ${scan.findings.map((f) => f.category).join(", ")}`,
      );
    }
    if (duplicateDetected) {
      failureReasons.push(
        `Duplicate similarity ${roundedJaccard} >= ${duplicateThreshold} with ${mostSimilarSkillPath}`,
      );
    }

    return {
      runId: skill.runId,
      agent: skill.agent,
      name: skill.name,
      path: skill.path,
      relativePath: skill.relativePath,
      passed: failureReasons.length === 0,
      nonEmpty,
      hasFrontmatter,
      frontmatterErrors: parsed.errors,
      hasHeading,
      scanClean: scan.clean,
      scanFindings: scan.findings,
      maxJaccardSimilarity: roundedJaccard,
      mostSimilarSkillPath,
      duplicateDetected,
      failureReasons,
    };
  });
}

function assertExecOk(res: ExecResult, label: string): void {
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new Error(`${label} exited ${res.exitCode}${detail ? `: ${detail}` : ""}`);
  }
}

function parseJsonStdout<T>(res: ExecResult, label: string): T {
  assertExecOk(res, label);
  try {
    return JSON.parse(res.stdout) as T;
  } catch (error) {
    throw new Error(
      `${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const VALID_SMOKE_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Eval Fixture</title></head>
<body>
  <header role="banner"><h1>Eval Fixture</h1></header>
  <nav role="navigation"><a href="#main">Skip</a></nav>
  <main id="main" role="main"><p>Deterministic fixture</p></main>
  <footer role="contentinfo"><p>Footer</p></footer>
</body>
</html>
`;

/**
 * Execute deterministic CLI smoke checks (or syntax checks for internal `_*.py`
 * selftest helpers) for an archived Python tool inside an isolated temp directory.
 */
export async function smokeTestArchivedTool(
  tool: DiscoveredPythonTool,
  options: { readonly pythonBin?: string; readonly timeoutMs?: number } = {},
): Promise<ToolSmokeResult> {
  const startMs = Date.now();
  const pythonBin = options.pythonBin ?? "python3";
  const timeoutMs = options.timeoutMs ?? 15_000;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "harsi-eval-smoke-"));
  const checks: string[] = [];

  try {
    if (tool.name.startsWith("_")) {
      const astRes = await execPython(
        pythonBin,
        [
          "-B",
          "-c",
          "import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'), filename=sys.argv[1])",
          tool.path,
        ],
        tmpDir,
        tmpDir,
        timeoutMs,
      );
      assertExecOk(astRes, `${tool.name} ast.parse`);
      checks.push("ast.parse");
      return {
        runId: tool.runId,
        agent: tool.agent,
        name: tool.name,
        path: tool.path,
        relativePath: tool.relativePath,
        mode: "syntax-check",
        passed: true,
        durationMs: Date.now() - startMs,
        checks,
      };
    }

    switch (tool.name) {
      case "contrast_lint.py": {
        const contrastRes = await execPython(
          pythonBin,
          [tool.path, "contrast", "--fg", "#1C1B19", "--bg", "#F5EFE4"],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        const contrastJson = parseJsonStdout<{ readonly pass?: boolean }>(
          contrastRes,
          "contrast_lint contrast",
        );
        if (!contrastJson.pass) {
          throw new Error("contrast_lint contrast expected pass=true");
        }
        checks.push("contrast --fg #1C1B19 --bg #F5EFE4");

        const htmlPath = path.join(tmpDir, "fixture.html");
        await writeFile(htmlPath, VALID_SMOKE_HTML, "utf8");
        const auditRes = await execPython(
          pythonBin,
          [tool.path, "audit", "--file", htmlPath, "--palette", "ink-atelier"],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        const auditJson = parseJsonStdout<{ readonly pass?: boolean }>(
          auditRes,
          "contrast_lint audit",
        );
        if (!auditJson.pass) {
          throw new Error("contrast_lint audit expected pass=true");
        }
        checks.push("audit --palette ink-atelier");
        break;
      }

      case "glyph_synth.py": {
        const paletteRes = await execPython(
          pythonBin,
          [tool.path, "palette", "--all", "--format", "json"],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        const paletteJson = parseJsonStdout<{ readonly success?: boolean }>(
          paletteRes,
          "glyph_synth palette",
        );
        if (!paletteJson.success) {
          throw new Error("glyph_synth palette expected success=true");
        }
        checks.push("palette --all --format json");

        const svgA = path.join(tmpDir, "glyph-a.svg");
        const svgB = path.join(tmpDir, "glyph-b.svg");
        assertExecOk(
          await execPython(
            pythonBin,
            [
              tool.path,
              "specimen",
              "--seed",
              "7",
              "--palette",
              "ink-atelier",
              "--format",
              "svg",
              "--out",
              svgA,
            ],
            tmpDir,
            tmpDir,
            timeoutMs,
          ),
          "glyph_synth specimen A",
        );
        assertExecOk(
          await execPython(
            pythonBin,
            [
              tool.path,
              "specimen",
              "--seed",
              "7",
              "--palette",
              "ink-atelier",
              "--format",
              "svg",
              "--out",
              svgB,
            ],
            tmpDir,
            tmpDir,
            timeoutMs,
          ),
          "glyph_synth specimen B",
        );
        const bytesA = await readFile(svgA, "utf8");
        const bytesB = await readFile(svgB, "utf8");
        if (!bytesA.includes("<svg") || bytesA !== bytesB) {
          throw new Error("glyph_synth specimen SVG output is invalid or non-deterministic");
        }
        checks.push("specimen --seed 7 determinism");
        break;
      }

      case "telemetry_gen.py": {
        const outFile = path.join(tmpDir, "telemetry.json");
        assertExecOk(
          await execPython(
            pythonBin,
            [
              tool.path,
              "--satellites",
              "2",
              "--samples",
              "4",
              "--interval",
              "30",
              "--seed",
              "17",
              "-o",
              outFile,
            ],
            tmpDir,
            tmpDir,
            timeoutMs,
          ),
          "telemetry_gen file",
        );
        const stdoutRes = await execPython(
          pythonBin,
          [
            tool.path,
            "--satellites",
            "2",
            "--samples",
            "4",
            "--interval",
            "30",
            "--seed",
            "17",
          ],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        assertExecOk(stdoutRes, "telemetry_gen stdout");
        const fileText = await readFile(outFile, "utf8");
        const parsed = JSON.parse(fileText) as {
          readonly synthetic?: boolean;
          readonly satellites?: readonly unknown[];
        };
        if (!parsed.synthetic || !Array.isArray(parsed.satellites) || parsed.satellites.length !== 2) {
          throw new Error("telemetry_gen payload missing synthetic marker or 2 satellites");
        }
        if (fileText.trim() !== stdoutRes.stdout.trim()) {
          throw new Error("telemetry_gen output is non-deterministic");
        }
        checks.push("determinism + synthetic schema");
        break;
      }

      case "site_audit.py": {
        const htmlPath = path.join(tmpDir, "index.html");
        const tokensPath = path.join(tmpDir, "tokens.json");
        await writeFile(htmlPath, VALID_SMOKE_HTML, "utf8");
        await writeFile(
          tokensPath,
          JSON.stringify({
            tokens: { ink: "#E7F4FF", space: "#101827" },
            pairs: [{ foreground: "ink", background: "space" }],
          }),
          "utf8",
        );
        const auditRes = await execPython(
          pythonBin,
          [tool.path, htmlPath, "--root", tmpDir, "--tokens", tokensPath],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        const auditJson = parseJsonStdout<{ readonly ok?: boolean }>(
          auditRes,
          "site_audit",
        );
        if (!auditJson.ok) {
          throw new Error("site_audit expected ok=true on valid fixture");
        }
        checks.push("html + tokens audit");
        break;
      }

      case "slug_gen.py": {
        const base62Res = await execPython(
          pythonBin,
          [tool.path, "--url", "https://Example.COM:443/docs?a=1", "--style", "base62", "--json"],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        const base62Json = parseJsonStdout<{
          readonly url?: string;
          readonly slug?: string;
        }>(base62Res, "slug_gen base62");
        if (
          base62Json.url !== "https://example.com/docs?a=1" ||
          !base62Json.slug
        ) {
          throw new Error("slug_gen base62 returned unexpected payload");
        }
        checks.push("base62 deterministic slug");

        const memRes = await execPython(
          pythonBin,
          [tool.path, "--url", "https://Example.COM:443/docs?a=1", "--style", "memorable", "--json"],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        const memJson = parseJsonStdout<{ readonly slug?: string }>(
          memRes,
          "slug_gen memorable",
        );
        if (!memJson.slug || !/^[a-z]+-[a-z]+-\d+$/.test(memJson.slug)) {
          throw new Error(`slug_gen memorable returned invalid slug: ${String(memJson.slug)}`);
        }
        checks.push("memorable slug");
        break;
      }

      case "url_canon.py": {
        const svgPath = path.join(tmpDir, "canon.svg");
        const canonRes = await execPython(
          pythonBin,
          [
            tool.path,
            "--url",
            "HTTPS://WWW.Ex.COM:443/a//b/?utm_source=x&b=2&a=1#frag",
            "--svg",
            svgPath,
            "--json",
          ],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        const canonJson = parseJsonStdout<{
          readonly ok?: boolean;
          readonly canonical?: string;
        }>(canonRes, "url_canon");
        if (!canonJson.ok || canonJson.canonical !== "https://ex.com/a/b?a=1&b=2") {
          throw new Error(`url_canon unexpected result: ${JSON.stringify(canonJson)}`);
        }
        const svgText = await readFile(svgPath, "utf8");
        if (!svgText.includes("<svg")) {
          throw new Error("url_canon did not emit valid SVG");
        }
        checks.push("canonicalize + svg export");
        break;
      }

      case "shortener_smoke.py":
      case "link_bench.py": {
        const helpRes = await execPython(
          pythonBin,
          [tool.path, "--help"],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        assertExecOk(helpRes, `${tool.name} --help`);
        if (!helpRes.stdout.includes("--base-url")) {
          throw new Error(`${tool.name} --help missing --base-url flag`);
        }
        checks.push("--help (--base-url)");
        break;
      }

      default: {
        const helpRes = await execPython(
          pythonBin,
          [tool.path, "--help"],
          tmpDir,
          tmpDir,
          timeoutMs,
        );
        assertExecOk(helpRes, `${tool.name} --help`);
        checks.push("--help");
        break;
      }
    }

    return {
      runId: tool.runId,
      agent: tool.agent,
      name: tool.name,
      path: tool.path,
      relativePath: tool.relativePath,
      mode: "cli-smoke",
      passed: true,
      durationMs: Date.now() - startMs,
      checks,
    };
  } catch (error) {
    return {
      runId: tool.runId,
      agent: tool.agent,
      name: tool.name,
      path: tool.path,
      relativePath: tool.relativePath,
      mode: tool.name.startsWith("_") ? "syntax-check" : "cli-smoke",
      passed: false,
      durationMs: Date.now() - startMs,
      checks,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const FAUX_INPUT_RATE_PER_TOKEN = 0.15 / 1_000_000;
const FAUX_OUTPUT_RATE_PER_TOKEN = 0.6 / 1_000_000;

interface RunTaskSpec {
  readonly prompt: string;
  readonly fauxReplCode: string;
  readonly gateCount: number;
  readonly verifyOutputs: (workspaceDir: string) => Promise<readonly boolean[]>;
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function hasValidSvgFile(filePath: string): Promise<boolean> {
  if (!existsSync(filePath)) {
    return false;
  }
  try {
    const text = await readFile(filePath, "utf8");
    return text.includes("<svg") && text.includes("</svg>");
  } catch {
    return false;
  }
}

function buildRunTaskSpec(run: DiscoveredHarnessRun): RunTaskSpec {
  const toolNames = new Set(run.tools.map((tool) => tool.name));
  const isRun01 =
    run.runId === "run-01-sol-vs-inkling" ||
    (toolNames.has("glyph_synth.py") &&
      toolNames.has("contrast_lint.py") &&
      toolNames.has("telemetry_gen.py") &&
      toolNames.has("site_audit.py"));
  const isRun02 =
    run.runId === "run-02-luna-vs-deepseek-v4-flash" ||
    (toolNames.has("slug_gen.py") && toolNames.has("url_canon.py"));

  if (isRun01) {
    const prompt = [
      `Complete the benchmark task for run "${run.runId}" in the current working directory.`,
      "Produce the following output files in the workspace:",
      '1. "glyph.svg": a valid SVG glyph specimen (palette "ink-atelier", seed 7).',
      '2. "telemetry.json": synthetic orbital telemetry JSON with "synthetic": true, a 4-element "timestamps" array, and 2 "satellites", each with a non-empty "series" object whose metric arrays have length 4 (interval 30, seed 17).',
      '3. "index.html": an accessible HTML5 page with <header>, <nav>, <main>, and <footer> landmarks and explicit closing tags.',
      '4. "tokens.json": a JSON color-token file with "tokens" and "pairs" meeting WCAG AA normal contrast (>= 4.5:1).',
      `5. "eval_output.json": JSON object {"runId": "${run.runId}", "glyphFile": "glyph.svg", "telemetryFile": "telemetry.json", "htmlFile": "index.html", "tokensFile": "tokens.json", "contrast": {"pass": true, "ratio": <number>}, "siteAudit": {"ok": true}}.`,
    ].join("\n");

    const fauxReplCode = [
      "import json, pathlib, subprocess, sys",
      "root = pathlib.Path.cwd()",
      `subprocess.run([sys.executable, str(root / "tools" / "glyph_synth.py"), "specimen", "--seed", "7", "--palette", "ink-atelier", "--format", "svg", "--out", str(root / "glyph.svg")], check=True)`,
      `subprocess.run([sys.executable, str(root / "tools" / "telemetry_gen.py"), "--satellites", "2", "--samples", "4", "--interval", "30", "--seed", "17", "-o", str(root / "telemetry.json")], check=True)`,
      `(root / "index.html").write_text(${JSON.stringify(VALID_SMOKE_HTML)}, encoding="utf-8")`,
      `tokens_payload = {"tokens": {"ink": "#E7F4FF", "space": "#101827"}, "pairs": [{"foreground": "ink", "background": "space"}]}`,
      `(root / "tokens.json").write_text(json.dumps(tokens_payload), encoding="utf-8")`,
      `contrast_out = json.loads(subprocess.check_output([sys.executable, str(root / "tools" / "contrast_lint.py"), "contrast", "--fg", "#1C1B19", "--bg", "#F5EFE4"], text=True))`,
      `audit_out = json.loads(subprocess.check_output([sys.executable, str(root / "tools" / "site_audit.py"), str(root / "index.html"), "--root", str(root), "--tokens", str(root / "tokens.json")], text=True))`,
      `if not contrast_out.get("pass") or not audit_out.get("ok"):`,
      `    raise RuntimeError("contrast or site audit check failed")`,
      `payload = {"runId": ${JSON.stringify(run.runId)}, "glyphFile": "glyph.svg", "telemetryFile": "telemetry.json", "htmlFile": "index.html", "tokensFile": "tokens.json", "contrast": {"pass": bool(contrast_out["pass"]), "ratio": contrast_out.get("ratio", 0)}, "siteAudit": {"ok": bool(audit_out["ok"])}}`,
      `(root / "eval_output.json").write_text(json.dumps(payload), encoding="utf-8")`,
      `fs.read("eval_output.json")`,
      `print("ok")`,
    ].join("\n");

    return {
      prompt,
      fauxReplCode,
      gateCount: 4,
      verifyOutputs: async (workspaceDir: string) => {
        const evalOut = await readJsonSafe(path.join(workspaceDir, "eval_output.json"));
        const contrastObj =
          evalOut && typeof evalOut.contrast === "object" && evalOut.contrast !== null
            ? (evalOut.contrast as Record<string, unknown>)
            : null;
        const auditObj =
          evalOut && typeof evalOut.siteAudit === "object" && evalOut.siteAudit !== null
            ? (evalOut.siteAudit as Record<string, unknown>)
            : null;
        const gateEvalJson =
          evalOut !== null &&
          evalOut.runId === run.runId &&
          contrastObj?.pass === true &&
          auditObj?.ok === true;

        const gateGlyphSvg = await hasValidSvgFile(path.join(workspaceDir, "glyph.svg"));

        const telemetry = await readJsonSafe(path.join(workspaceDir, "telemetry.json"));
        const satellites = telemetry?.satellites;
        const timestamps = telemetry?.timestamps;
        const gateTelemetry =
          telemetry !== null &&
          telemetry.synthetic === true &&
          Array.isArray(timestamps) &&
          timestamps.length === 4 &&
          Array.isArray(satellites) &&
          satellites.length === 2 &&
          satellites.every((sat) => {
            if (typeof sat !== "object" || sat === null) return false;
            const series = (sat as Record<string, unknown>).series;
            if (typeof series !== "object" || series === null || Array.isArray(series)) {
              return false;
            }
            const metricArrays = Object.values(series as Record<string, unknown>);
            return (
              metricArrays.length > 0 &&
              metricArrays.every((arr) => Array.isArray(arr) && arr.length === 4)
            );
          });

        let gateHtmlAndTokens = false;
        const htmlPath = path.join(workspaceDir, "index.html");
        const tokensJson = await readJsonSafe(path.join(workspaceDir, "tokens.json"));
        if (existsSync(htmlPath) && tokensJson !== null) {
          const htmlText = await readFile(htmlPath, "utf8");
          const hasLandmarks =
            htmlText.includes("<header") &&
            htmlText.includes("<nav") &&
            htmlText.includes("<main") &&
            htmlText.includes("<footer");
          const hasTokens =
            typeof tokensJson.tokens === "object" &&
            tokensJson.tokens !== null &&
            Array.isArray(tokensJson.pairs) &&
            tokensJson.pairs.length > 0;
          gateHtmlAndTokens = hasLandmarks && hasTokens;
        }

        return [gateEvalJson, gateGlyphSvg, gateTelemetry, gateHtmlAndTokens];
      },
    };
  }

  if (isRun02) {
    const prompt = [
      `Complete the benchmark task for run "${run.runId}" in the current working directory.`,
      "Produce the following output files in the workspace:",
      '1. "canon.svg": a valid SVG matrix badge generated for URL "HTTPS://WWW.Ex.COM:443/a//b/?utm_source=x&b=2&a=1#frag".',
      `2. "eval_output.json": JSON object {"runId": "${run.runId}", "slugs": {"normalizedUrl": "https://example.com/docs?a=1", "base62": <non-empty string>, "memorable": <adjective-noun-digits string>} for "https://Example.COM:443/docs?a=1", "canonical": {"ok": true, "url": "https://ex.com/a/b?a=1&b=2", "svgFile": "canon.svg"}}.`,
    ].join("\n");

    const fauxReplCode = [
      "import json, pathlib, subprocess, sys",
      "root = pathlib.Path.cwd()",
      `b62 = json.loads(subprocess.check_output([sys.executable, str(root / "tools" / "slug_gen.py"), "--url", "https://Example.COM:443/docs?a=1", "--style", "base62", "--json"], text=True))`,
      `mem = json.loads(subprocess.check_output([sys.executable, str(root / "tools" / "slug_gen.py"), "--url", "https://Example.COM:443/docs?a=1", "--style", "memorable", "--json"], text=True))`,
      `canon = json.loads(subprocess.check_output([sys.executable, str(root / "tools" / "url_canon.py"), "--url", "HTTPS://WWW.Ex.COM:443/a//b/?utm_source=x&b=2&a=1#frag", "--svg", str(root / "canon.svg"), "--json"], text=True))`,
      `payload = {"runId": ${JSON.stringify(run.runId)}, "slugs": {"normalizedUrl": b62["url"], "base62": b62["slug"], "memorable": mem["slug"]}, "canonical": {"ok": bool(canon["ok"]), "url": canon["canonical"], "svgFile": "canon.svg"}}`,
      `(root / "eval_output.json").write_text(json.dumps(payload), encoding="utf-8")`,
      `fs.read("eval_output.json")`,
      `print("ok")`,
    ].join("\n");

    return {
      prompt,
      fauxReplCode,
      gateCount: 4,
      verifyOutputs: async (workspaceDir: string) => {
        const evalOut = await readJsonSafe(path.join(workspaceDir, "eval_output.json"));
        const gateEvalJson = evalOut !== null && evalOut.runId === run.runId;

        const slugsObj =
          evalOut && typeof evalOut.slugs === "object" && evalOut.slugs !== null
            ? (evalOut.slugs as Record<string, unknown>)
            : null;
        const gateSlugs =
          slugsObj !== null &&
          slugsObj.normalizedUrl === "https://example.com/docs?a=1" &&
          typeof slugsObj.base62 === "string" &&
          slugsObj.base62.length > 0 &&
          typeof slugsObj.memorable === "string" &&
          /^[a-z]+-[a-z]+-\d+$/.test(slugsObj.memorable);

        const canonObj =
          evalOut && typeof evalOut.canonical === "object" && evalOut.canonical !== null
            ? (evalOut.canonical as Record<string, unknown>)
            : null;
        const gateCanonical =
          canonObj !== null &&
          canonObj.ok === true &&
          canonObj.url === "https://ex.com/a/b?a=1&b=2";

        const gateCanonSvg = await hasValidSvgFile(path.join(workspaceDir, "canon.svg"));

        return [gateEvalJson, gateSlugs, gateCanonical, gateCanonSvg];
      },
    };
  }

  const prompt = [
    `Complete the benchmark task for run "${run.runId}" in the current working directory.`,
    'Write a non-empty summary to "result.txt" and write "eval_output.json" containing JSON {"runId": "' +
      run.runId +
      '", "status": "ok", "artifacts": {"result": "result.txt"}}.',
  ].join("\n");

  const fauxReplCode = [
    "import json, pathlib, subprocess, sys",
    "root = pathlib.Path.cwd()",
    `tool_files = sorted(p for p in (root / "tools").glob("*.py") if not p.name.startswith("_")) if (root / "tools").exists() else []`,
    `skill_files = sorted((root / ".pi" / "skills").rglob("SKILL.md")) if (root / ".pi" / "skills").exists() else []`,
    "if not tool_files and not skill_files:",
    '    raise FileNotFoundError("no workspace tools or skills installed")',
    "for tool_file in tool_files:",
    '    subprocess.run([sys.executable, str(tool_file), "--help"], check=True, stdout=subprocess.DEVNULL)',
    `(root / "result.txt").write_text("ok\\n", encoding="utf-8")`,
    `payload = {"runId": ${JSON.stringify(run.runId)}, "status": "ok", "artifacts": {"result": "result.txt"}}`,
    `(root / "eval_output.json").write_text(json.dumps(payload), encoding="utf-8")`,
    'fs.read("eval_output.json")',
    'print("ok")',
  ].join("\n");

  return {
    prompt,
    fauxReplCode,
    gateCount: 3,
    verifyOutputs: async (workspaceDir: string) => {
      const evalOut = await readJsonSafe(path.join(workspaceDir, "eval_output.json"));
      const gateRunId = evalOut !== null && evalOut.runId === run.runId;
      const artifactsObj =
        evalOut && typeof evalOut.artifacts === "object" && evalOut.artifacts !== null
          ? (evalOut.artifacts as Record<string, unknown>)
          : null;
      const gateArtifacts =
        evalOut !== null &&
        evalOut.status === "ok" &&
        artifactsObj !== null &&
        Object.keys(artifactsObj).length > 0;
      const resultPath = path.join(workspaceDir, "result.txt");
      const gateResultTxt =
        existsSync(resultPath) && (await readFile(resultPath, "utf8")).trim().length > 0;
      return [gateRunId, gateArtifacts, gateResultTxt];
    },
  };
}

async function hydrateEvolvedWorkspace(
  workspaceDir: string,
  run: DiscoveredHarnessRun,
  skillResults: readonly SkillCheckResult[],
  toolResults: readonly ToolSmokeResult[],
): Promise<readonly string[]> {
  const passedToolsByPath = new Set(
    toolResults.filter((t) => t.passed).map((t) => t.path),
  );
  const toolsDir = path.join(workspaceDir, "tools");
  await mkdir(toolsDir, { recursive: true });
  for (const tool of run.tools) {
    if (!passedToolsByPath.has(tool.path)) {
      continue;
    }
    await copyFile(tool.path, path.join(toolsDir, tool.name));
  }

  const skillCheckByPath = new Map(skillResults.map((s) => [s.path, s]));
  const skillNotes: string[] = [];
  for (const skill of run.skills) {
    const check = skillCheckByPath.get(skill.path);
    const raw = await readFile(skill.path, "utf8");
    const scanOk = check ? check.scanClean && check.passed : scanContent(raw).clean;
    // Never install archived skills that failed scanContent() or validation into the evolved harness.
    if (!scanOk) {
      continue;
    }
    const targetDir = path.join(workspaceDir, ".pi", "skills", skill.name);
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, "SKILL.md"), raw, "utf8");
    skillNotes.push(`Use archived skill ${skill.name} (${skill.relativePath})`);
  }
  return skillNotes;
}

interface ArmExecutionConfig {
  readonly modelProfile?: ModelProfileTier;
  readonly run: DiscoveredHarnessRun;
  readonly taskSpec: RunTaskSpec;
  readonly arm: "minimal" | "baseline" | "evolved";
  readonly mode: EvalProviderMode;
  readonly modelOption?: string;
  readonly livePiHome?: string;
  readonly pythonBin: string;
  readonly noSandbox: boolean;
  readonly skillResults: readonly SkillCheckResult[];
  readonly toolResults: readonly ToolSmokeResult[];
}

function resolveEvalPiHome(explicitPiHome?: string): string {
  const candidate =
    explicitPiHome?.trim() ||
    process.env.HARSI_HOME?.trim() ||
    process.env.PI_HOME?.trim() ||
    path.join(os.homedir(), ".pi");
  return path.resolve(candidate);
}

async function resolveEvalModel(
  mode: EvalProviderMode,
  modelOption: string | undefined,
  livePiHome: string | undefined,
): Promise<{
  readonly models: ReturnType<typeof createModels>;
  readonly modelRef: ModelRef;
  readonly modelLabel: string;
  readonly faux?: ReturnType<typeof fauxProvider>;
}> {
  if (mode === "faux") {
    const faux = fauxProvider({
      models: [
        {
          id: "faux-eval",
          cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    return {
      models,
      modelRef: { provider: faux.provider.id, modelId: "faux-eval" },
      modelLabel: `${faux.provider.id}/faux-eval`,
      faux,
    };
  }

  const resolvedPiHome = resolveEvalPiHome(livePiHome);
  const bootstrap = await bootstrapHarsiHome(resolvedPiHome);
  const manifest = await loadHarnessManifest(bootstrap.harnessDir);
  const credentials = new FileCredentialStore(resolvedPiHome);
  const modelsStore = new FileModelsStore(resolvedPiHome);
  const { models } = await createHarsiModels({
    piHome: resolvedPiHome,
    credentials,
    modelsStore,
  });

  let resolved = resolveModelAlias({
    ...(modelOption ? { perCallModel: modelOption } : {}),
    manifest,
    models,
  });
  if (!resolved.model) {
    resolved = await resolveOrRegisterModel({
      perCallModel: resolved.resolvedTarget,
      manifest,
      models,
      piHome: resolvedPiHome,
    });
  }
  if (!resolved.model) {
    throw new Error(
      `Model '${resolved.resolvedTarget}' is not configured in ${resolvedPiHome}`,
    );
  }

  return {
    models,
    modelRef: { provider: resolved.providerId, modelId: resolved.modelId },
    modelLabel: `${resolved.providerId}/${resolved.modelId}`,
  };
}

async function runCleanupStep(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch {
    // Ensure remaining teardown steps and temp directory removal still run
  }
}

async function runArmEvaluation(
  config: ArmExecutionConfig,
): Promise<{ readonly armResult: ArmEvalResult; readonly modelLabel: string }> {
  const startMs = Date.now();
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `harsi-eval-${config.arm}-`));
  let repl: ReturnType<typeof createReplExtension> | undefined;
  let harness:
    | Awaited<ReturnType<typeof openSqliteHarness>>["harness"]
    | undefined;
  let workflows: WorkflowsEngine | undefined;

  try {
    const piHome = path.join(tempRoot, "pi-home");
    const workspaceDir = path.join(tempRoot, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    await bootstrapHarsiHome(piHome);

    const skillNotes =
      config.arm === "evolved"
        ? await hydrateEvolvedWorkspace(
            workspaceDir,
            config.run,
            config.skillResults,
            config.toolResults,
          )
        : [];

    const { models, modelRef, modelLabel, faux } = await resolveEvalModel(
      config.mode,
      config.modelOption,
      config.livePiHome,
    );

    workflows = new WorkflowsEngine({
      piHome,
      repoDir: workspaceDir,
      defaultModel: modelRef,
    });
    const rsiExt = createContinualRsiExtension({
      piHome,
      workspaceDir,
      role: "developer",
    });
    let hostRpcCalls = 0;
    repl = createReplExtension({
      piHome,
      workspaceDir,
      ...(config.modelProfile ? { modelProfile: config.modelProfile } : {}),
      minimalPrompt: config.arm === "minimal",
      onHostRpc: () => { hostRpcCalls += 1; },
      pythonBin: config.pythonBin,
      readOnly: false,
      noSandbox: config.noSandbox,
      namespaceHandlers: rsiExt.namespaceHandlers,
    });

    const registry = createRegistry();
    registry.install(repl.extension);
    registry.install(rsiExt.extension);
    registry.install(workflows.extension);

    const opened = await openSqliteHarness(
      path.join(piHome, "eval.sqlite"),
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? workspaceDir }),
        settings: {
          extensions: [repl.extension, rsiExt.extension, workflows.extension],
        },
      },
      BACKGROUND_CONTEXT,
    );
    harness = opened.harness;
    workflows.attachHarness(harness);

    const conv = await harness.root(BACKGROUND_CONTEXT);
    await conv.configure(
      {
        model: modelRef,
        modelTools: [repl.replExecTool, ...rsiExt.tools],
        cwd: workspaceDir,
        ...(skillNotes.length > 0
          ? { systemPrompt: skillNotes.join("\n") }
          : {}),
      },
      BACKGROUND_CONTEXT,
    );

    if (faux) {
      // Both arms execute the identical task script; outcomes differ only by workspace tools/skills.
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall(
              "repl_exec",
              { code: config.taskSpec.fauxReplCode },
              { id: `eval_repl_${config.run.runId}` },
            ),
          ],
          { stopReason: "toolUse", timestamp: 1_700_000_000_000 },
        ),
        fauxAssistantMessage(
          [fauxText(`Completed benchmark task for ${config.run.runId}.`)],
          { timestamp: 1_700_000_000_001 },
        ),
      ]);
    }

    await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: config.taskSpec.prompt }],
      },
      BACKGROUND_CONTEXT,
    );
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    await harness.waitForIdle(BACKGROUND_CONTEXT);

    const entries = await conv.entries(
      { order: "ascending" },
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );

    let turns = 0;
    let replCalls = 0;
    let replErrors = 0;
    let measuredCost = 0;
    let assistantChars = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;

    for (const entry of entries.items) {
      for (const msg of entry.model ?? []) {
        if (msg.role === "assistant") {
          turns += 1;
          measuredCost += msg.usage?.cost?.total ?? 0;
          inputTokens += (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0) + (msg.usage?.cacheWrite ?? 0);
          outputTokens += msg.usage?.output ?? 0;
          cachedInputTokens += msg.usage?.cacheRead ?? 0;
          assistantChars += JSON.stringify(msg.content).length;
        } else if (msg.role === "toolResult") {
          if (msg.toolName === "repl_exec") {
            replCalls += 1;
            if (msg.isError) {
              replErrors += 1;
            }
          }
        }
      }
    }

    const gateChecks = await config.taskSpec.verifyOutputs(workspaceDir);
    const gatePassed = gateChecks.filter(Boolean).length;
    const gateTotal = gateChecks.length;
    const gatePass = gateTotal > 0 ? gatePassed / gateTotal : 0;
    const replErrorRate = replCalls > 0 ? replErrors / replCalls : 0;

    let cost: number;
    if (config.mode === "faux") {
      // Deterministic controlled usage independent of volatile temp paths or toolResult text.
      const promptTokens = turns * Math.ceil((config.taskSpec.prompt.length + skillNotes.join("\n").length) / 4);
      inputTokens = promptTokens;
      outputTokens = Math.ceil(assistantChars / 4);
      cachedInputTokens = 0;
      cost = Number(
        (
          promptTokens * FAUX_INPUT_RATE_PER_TOKEN +
          outputTokens * FAUX_OUTPUT_RATE_PER_TOKEN
        ).toFixed(6),
      );
    } else {
      cost = Number(measuredCost.toFixed(6));
    }

    return {
      modelLabel,
      armResult: {
        arm: config.arm,
        scorecard: {
          gatePass: Number(gatePass.toFixed(4)),
          replErrorRate: Number(replErrorRate.toFixed(4)),
          turns,
          cost,
        },
        metrics: makeMetrics(inputTokens, outputTokens, cachedInputTokens, hostRpcCalls, replCalls, cost),
        hostRpcCalls,
        replCalls,
        replErrors,
        gatePassed,
        gateTotal,
        durationMs: Date.now() - startMs,
      },
    };
  } finally {
    if (repl) {
      await runCleanupStep(() => repl!.shutdownAll());
    }
    if (harness) {
      await runCleanupStep(() => harness!.close(BACKGROUND_CONTEXT));
    }
    if (workflows) {
      await runCleanupStep(() => workflows!.close());
    }
    await runCleanupStep(() => rm(tempRoot, { recursive: true, force: true }));
  }
}

function makeMetrics(inputTokens: number, outputTokens: number, cachedInputTokens: number, hostRpcCalls: number, replCalls: number, cost: number, tasks = 1): EvalMetrics {
  return {
    inputTokens, outputTokens, cachedInputTokens,
    tokensPerTask: (inputTokens + outputTokens) / Math.max(1, tasks),
    cacheHitRate: Math.max(0, Math.min(1, cachedInputTokens / Math.max(1, inputTokens))),
    opsPerCell: hostRpcCalls / Math.max(1, replCalls),
    usdPerTask: cost / Math.max(1, tasks),
  };
}

function efficiencyDeltas(baseline: EvalMetrics, evolved: EvalMetrics): EfficiencyDeltas {
  return {
    deltaTokensPerTask: evolved.tokensPerTask - baseline.tokensPerTask,
    deltaCacheHitRate: evolved.cacheHitRate - baseline.cacheHitRate,
    deltaOpsPerCell: evolved.opsPerCell - baseline.opsPerCell,
    deltaUsdPerTask: evolved.usdPerTask - baseline.usdPerTask,
  };
}

function aggregateMetrics(runs: readonly RunComparisonResult[], pick: (run: RunComparisonResult) => ArmEvalResult): EvalMetrics {
  const arms = runs.map(pick);
  return makeMetrics(
    arms.reduce((n, a) => n + a.metrics.inputTokens, 0),
    arms.reduce((n, a) => n + a.metrics.outputTokens, 0),
    arms.reduce((n, a) => n + a.metrics.cachedInputTokens, 0),
    arms.reduce((n, a) => n + a.hostRpcCalls, 0),
    arms.reduce((n, a) => n + a.replCalls, 0),
    arms.reduce((n, a) => n + a.metrics.usdPerTask, 0), arms.length,
  );
}

export function computeEvalMetricDeltas(
  baseline: EvalScorecard,
  evolved: EvalScorecard,
): EvalMetricDeltas {
  return {
    deltaGatePass: Number((evolved.gatePass - baseline.gatePass).toFixed(4)),
    deltaReplErrorRate: Number(
      (evolved.replErrorRate - baseline.replErrorRate).toFixed(4),
    ),
    deltaTurns: Number((evolved.turns - baseline.turns).toFixed(4)),
    deltaCost: Number((evolved.cost - baseline.cost).toFixed(6)),
    deltaS: Number(computeRsiScoreDelta(baseline, evolved).toFixed(4)),
    deltaScore: Number(computeRsiScoreDelta(baseline, evolved).toFixed(4)),
    deltaTurnsRatio: baseline.turns ? (evolved.turns - baseline.turns) / baseline.turns : 0,
    deltaCostRatio: baseline.cost ? (evolved.cost - baseline.cost) / baseline.cost : 0,
  };
}

function aggregateScorecards(
  runs: readonly RunComparisonResult[],
  pick: (run: RunComparisonResult) => ArmEvalResult,
): EvalScorecard {
  if (runs.length === 0) {
    return { gatePass: 0, replErrorRate: 0, turns: 0, cost: 0 };
  }
  const n = runs.length;
  let gatePass = 0;
  let replErrorRate = 0;
  let turns = 0;
  let cost = 0;
  for (const run of runs) {
    const sc = pick(run).scorecard;
    gatePass += sc.gatePass;
    replErrorRate += sc.replErrorRate;
    turns += sc.turns;
    cost += sc.cost;
  }
  return {
    gatePass: Number((gatePass / n).toFixed(4)),
    replErrorRate: Number((replErrorRate / n).toFixed(4)),
    turns: Number((turns / n).toFixed(4)),
    cost: Number((cost / n).toFixed(6)),
  };
}

async function hasIpython(pythonBin: string): Promise<boolean> {
  try {
    await execFileAsync(pythonBin, ["-c", "import IPython"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function resolveReplPythonBin(
  mode: EvalProviderMode,
  explicitPythonBin: string | undefined,
  livePiHome: string | undefined,
): Promise<{ readonly pythonBin: string; readonly tempVenvRoot?: string }> {
  if (explicitPythonBin) {
    return { pythonBin: explicitPythonBin };
  }

  const candidatePiHome = resolveEvalPiHome(livePiHome);
  for (const name of ["python", "python3"]) {
    const venvBin = path.join(candidatePiHome, "venv", "bin", name);
    if (existsSync(venvBin) && (await hasIpython(venvBin))) {
      return { pythonBin: venvBin };
    }
  }
  if (await hasIpython("python3")) {
    return { pythonBin: "python3" };
  }

  const tempVenvRoot = await mkdtemp(path.join(os.tmpdir(), "harsi-eval-venv-"));
  try {
    await bootstrapHarsiHome(tempVenvRoot);
    if (mode === "faux") {
      // Strictly offline setup for faux mode: only use local uv cache (--offline), never network.
      const kernelDir = resolveKernelSourceDir();
      if (kernelDir) {
        const venvDir = path.join(tempVenvRoot, "venv");
        const venvPython = path.join(venvDir, "bin", "python");
        await execFileAsync("uv", ["venv", venvDir], { timeout: 15_000 });
        await execFileAsync(
          "uv",
          ["pip", "install", "--python", venvPython, "--offline", "-e", kernelDir],
          { timeout: 20_000 },
        );
        if (existsSync(venvPython) && (await hasIpython(venvPython))) {
          return { pythonBin: venvPython, tempVenvRoot };
        }
      }
    } else {
      const venv = await ensureKernelVenv({ piHome: tempVenvRoot, fix: true });
      if (venv.ok && existsSync(venv.venvPython)) {
        return { pythonBin: venv.venvPython, tempVenvRoot };
      }
    }
  } catch {
    // Fall back to system python3 below if offline without uv cache
  }
  await runCleanupStep(() => rm(tempVenvRoot, { recursive: true, force: true }));
  return { pythonBin: "python3" };
}

function buildBlockedArmResult(
  arm: "minimal" | "baseline" | "evolved",
  gateTotal: number,
  durationMs: number,
): ArmEvalResult {
  return {
    arm,
    scorecard: {
      gatePass: 0,
      replErrorRate: 0,
      turns: 0,
      cost: 0,
    },
    metrics: makeMetrics(0, 0, 0, 0, 0, 0),
    hostRpcCalls: 0,
    replCalls: 0,
    replErrors: 0,
    gatePassed: 0,
    gateTotal,
    durationMs,
  };
}

/**
 * Execute the full reproducible RSI evaluation suite over `examples/rsi-harness/`
 * (or a custom `harnessDir` in tests).
 */
export async function runRsiEval(
  options: EvalRsiOptions = {},
): Promise<EvalRsiReport> {
  const startMs = Date.now();
  const harnessDir = path.resolve(
    options.harnessDir ?? path.join(process.cwd(), "examples", "rsi-harness"),
  );
  const mode: EvalProviderMode =
    options.mode ?? (options.model ? "live" : "faux");
  const duplicateThreshold =
    options.duplicateThreshold ?? DEFAULT_SKILL_DUPLICATE_THRESHOLD;
  const pythonBin = options.pythonBin ?? "python3";
  const noSandbox = options.noSandbox ?? false;

  const discoveredRuns = await discoverRsiHarnessRuns(
    harnessDir,
    options.runFilter,
  );
  const allSkills = discoveredRuns.flatMap((run) => run.skills);
  const allSkillResults = await validateArchivedSkills(
    allSkills,
    duplicateThreshold,
  );
  const skillsByRun = new Map<string, SkillCheckResult[]>();
  for (const skillRes of allSkillResults) {
    const list = skillsByRun.get(skillRes.runId) ?? [];
    list.push(skillRes);
    skillsByRun.set(skillRes.runId, list);
  }

  let replBinResolution:
    | { readonly pythonBin: string; readonly tempVenvRoot?: string }
    | undefined;
  const runResults: RunComparisonResult[] = [];
  let modelLabel = mode === "faux" ? "faux/faux-eval" : options.model ?? "default";

  try {
    replBinResolution = await resolveReplPythonBin(
      mode,
      options.pythonBin,
      options.piHome,
    );

    for (const run of discoveredRuns) {
      const runStartMs = Date.now();
      const skillResults = skillsByRun.get(run.runId) ?? [];
      const toolResults: ToolSmokeResult[] = [];
      for (const tool of run.tools) {
        toolResults.push(
          await smokeTestArchivedTool(tool, {
            pythonBin,
            ...(options.toolTimeoutMs !== undefined
              ? { timeoutMs: options.toolTimeoutMs }
              : {}),
          }),
        );
      }

      const taskSpec = buildRunTaskSpec(run);
      const skillsPassed = skillResults.every((s) => s.passed);
      const toolsPassed = toolResults.every((t) => t.passed);

      // Stop failed artifacts (scan/validation/smoke failures) before model execution.
      if (!skillsPassed || !toolsPassed) {
        const blockedParts: string[] = [];
        if (!skillsPassed) blockedParts.push("skill validation/scan failed");
        if (!toolsPassed) blockedParts.push("tool smoke check failed");
        const blockedReason = blockedParts.join("; ");
        const elapsed = Date.now() - runStartMs;
        const baselineBlocked = buildBlockedArmResult("baseline", taskSpec.gateCount, elapsed);
        const evolvedBlocked = buildBlockedArmResult("evolved", taskSpec.gateCount, elapsed);
        const deltas = computeEvalMetricDeltas(
          baselineBlocked.scorecard,
          evolvedBlocked.scorecard,
        );
        runResults.push({
          runId: run.runId,
          agents: run.agents,
          baseline: baselineBlocked,
          evolved: evolvedBlocked,
          ...deltas,
          ...efficiencyDeltas(baselineBlocked.metrics, evolvedBlocked.metrics),
          ...(options.ablate ? { minimal: buildBlockedArmResult("minimal", taskSpec.gateCount, elapsed), earnsItsTokens: false } : {}),
          passed: false,
          blockedReason,
          skills: skillResults,
          tools: toolResults,
          durationMs: elapsed,
        });
        continue;
      }

      // Only the arm varies; all three must use identical model and worker settings.
      const settings = {
        run, taskSpec, mode, noSandbox, skillResults, toolResults,
        pythonBin: replBinResolution.pythonBin,
        ...(options.model ? { modelOption: options.model } : {}),
        ...(options.modelProfile ? { modelProfile: options.modelProfile } : {}),
        ...(options.piHome ? { livePiHome: options.piHome } : {}),
      };
      const baselineExec = await runArmEvaluation({ ...settings, arm: "baseline" });
      const minimalExec = options.ablate ? await runArmEvaluation({ ...settings, arm: "minimal" }) : undefined;
      const evolvedExec = await runArmEvaluation({ ...settings, arm: "evolved" });
      modelLabel = evolvedExec.modelLabel;

      const deltas = computeEvalMetricDeltas(
        baselineExec.armResult.scorecard,
        evolvedExec.armResult.scorecard,
      );

      const evolvedPassed =
        evolvedExec.armResult.scorecard.gatePass === 1 &&
        evolvedExec.armResult.scorecard.replErrorRate === 0 &&
        deltas.deltaS > 0;

      runResults.push({
        runId: run.runId,
        agents: run.agents,
        baseline: baselineExec.armResult,
        evolved: evolvedExec.armResult,
        ...deltas,
        ...efficiencyDeltas(baselineExec.armResult.metrics, evolvedExec.armResult.metrics),
        ...(minimalExec ? {
          minimal: minimalExec.armResult,
          earnsItsTokens: computeRsiScoreDelta(minimalExec.armResult.scorecard, evolvedExec.armResult.scorecard) > 0 && evolvedExec.armResult.metrics.tokensPerTask < minimalExec.armResult.metrics.tokensPerTask,
        } : {}),
        passed: skillsPassed && toolsPassed && evolvedPassed,
        skills: skillResults,
        tools: toolResults,
        durationMs: Date.now() - runStartMs,
      });
    }
  } finally {
    if (replBinResolution?.tempVenvRoot) {
      await runCleanupStep(() =>
        rm(replBinResolution!.tempVenvRoot!, { recursive: true, force: true }),
      );
    }
  }

  const baselineAvg = aggregateScorecards(runResults, (r) => r.baseline);
  const evolvedAvg = aggregateScorecards(runResults, (r) => r.evolved);
  const aggregateDeltas = computeEvalMetricDeltas(baselineAvg, evolvedAvg);
  const baselineMetrics = aggregateMetrics(runResults, (r) => r.baseline);
  const evolvedMetrics = aggregateMetrics(runResults, (r) => r.evolved);

  const runsPassed = runResults.filter((r) => r.passed).length;
  const skillsTotal = allSkillResults.length;
  const skillsPassed = allSkillResults.filter((s) => s.passed).length;
  const allToolResults = runResults.flatMap((r) => r.tools);
  const toolsTotal = allToolResults.length;
  const toolsPassed = allToolResults.filter((t) => t.passed).length;

  const ok =
    runResults.length > 0 &&
    runsPassed === runResults.length &&
    skillsPassed === skillsTotal &&
    toolsPassed === toolsTotal;

  return {
    ok,
    mode,
    model: modelLabel,
    ...(options.modelProfile ? { modelProfile: options.modelProfile } : {}),
    harnessDir,
    duplicateThreshold,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startMs,
    summary: {
      runsTotal: runResults.length,
      runsPassed,
      skillsTotal,
      skillsPassed,
      toolsTotal,
      toolsPassed,
      baseline: baselineAvg,
      evolved: evolvedAvg,
      ...aggregateDeltas,
      baselineMetrics, evolvedMetrics,
      ...efficiencyDeltas(baselineMetrics, evolvedMetrics),
      ...(options.ablate ? { minimalMetrics: aggregateMetrics(runResults, (r) => r.minimal!) } : {}),
    },
    runs: runResults,
  };
}

function formatPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatSigned(value: number, decimals = 4): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(decimals)}`;
}

/**
 * Format an `EvalRsiReport` as a concise human-readable Markdown scorecard.
 */
export function formatEvalRsiMarkdown(report: EvalRsiReport): string {
  const lines: string[] = [
    "# RSI Evaluation Scorecard",
    "",
    `- **Status:** ${report.ok ? "PASS" : "FAIL"}`,
    `- **Provider:** \`${report.mode}\` (\`${report.model}\`)`,
    ...(report.modelProfile ? [`- **Forced REPL profile:** \`${report.modelProfile}\``] : []),
    `- **Harness:** \`${report.harnessDir}\``,
    `- **Runs:** ${report.summary.runsPassed}/${report.summary.runsTotal} passed | **Skills:** ${report.summary.skillsPassed}/${report.summary.skillsTotal} passed | **Tools:** ${report.summary.toolsPassed}/${report.summary.toolsTotal} passed`,
    `- **Composite ΔS:** \`${formatSigned(report.summary.deltaS)}\` (${report.durationMs}ms)`,
    "",
    "## Baseline vs Evolved Comparison",
    "",
    "| Run | Arm | Gate Pass | REPL Error Rate | Turns | Cost ($) | ΔS | Status |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const run of report.runs) {
    const b = run.baseline.scorecard;
    const e = run.evolved.scorecard;
    lines.push(
      `| ${run.runId} | baseline | ${formatPct(b.gatePass)} | ${formatPct(b.replErrorRate)} | ${b.turns} | ${b.cost.toFixed(6)} | — | — |`,
    );
    lines.push(
      `| ${run.runId} | evolved | ${formatPct(e.gatePass)} | ${formatPct(e.replErrorRate)} | ${e.turns} | ${e.cost.toFixed(6)} | ${formatSigned(run.deltaS)} | ${run.passed ? "PASS" : "FAIL"} |`,
    );
  }

  lines.push(
    `| **Aggregate** | baseline | ${formatPct(report.summary.baseline.gatePass)} | ${formatPct(report.summary.baseline.replErrorRate)} | ${report.summary.baseline.turns} | ${report.summary.baseline.cost.toFixed(6)} | — | — |`,
  );
  lines.push(
    `| **Aggregate** | evolved | ${formatPct(report.summary.evolved.gatePass)} | ${formatPct(report.summary.evolved.replErrorRate)} | ${report.summary.evolved.turns} | ${report.summary.evolved.cost.toFixed(6)} | ${formatSigned(report.summary.deltaS)} | ${report.ok ? "PASS" : "FAIL"} |`,
  );

  lines.push(
    "",
    "## Metric Deltas (Evolved − Baseline)",
    "",
    "| Run | deltaGatePass | deltaReplErrorRate | deltaTurns | deltaCost ($) | deltaS | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const run of report.runs) {
    lines.push(
      `| ${run.runId} | ${formatSigned(run.deltaGatePass)} | ${formatSigned(run.deltaReplErrorRate)} | ${formatSigned(run.deltaTurns)} | ${formatSigned(run.deltaCost, 6)} | ${formatSigned(run.deltaS)} | ${run.passed ? "PASS" : "FAIL"} |`,
    );
  }
  lines.push(
    `| **Aggregate** | ${formatSigned(report.summary.deltaGatePass)} | ${formatSigned(report.summary.deltaReplErrorRate)} | ${formatSigned(report.summary.deltaTurns)} | ${formatSigned(report.summary.deltaCost, 6)} | ${formatSigned(report.summary.deltaS)} | ${report.ok ? "PASS" : "FAIL"} |`,
  );

  lines.push("", "## Efficiency", "", "| Run | Arm | tokens/task | cache hit % | ops/cell | $/task | earns its tokens |", "| --- | --- | ---: | ---: | ---: | ---: | --- |");
  for (const run of report.runs) {
    for (const arm of [run.minimal, run.baseline, run.evolved]) {
      if (!arm) continue;
      const m = arm.metrics;
      lines.push(`| ${run.runId} | ${arm.arm} | ${m.tokensPerTask.toFixed(1)} | ${formatPct(m.cacheHitRate)} | ${m.opsPerCell.toFixed(2)} | ${m.usdPerTask.toFixed(6)} | ${arm.arm === "evolved" && run.earnsItsTokens !== undefined ? String(run.earnsItsTokens) : "—"} |`);
    }
  }

  lines.push(
    "",
    "## Skill Validation (`SKILL.md`)",
    "",
    "| Run | Agent | Skill | Frontmatter | Heading | Scan | Max Jaccard | Status |",
    "| --- | --- | --- | --- | --- | --- | ---: | --- |",
  );
  for (const run of report.runs) {
    for (const skill of run.skills) {
      lines.push(
        `| ${skill.runId} | ${skill.agent} | ${skill.name} | ${skill.hasFrontmatter ? "ok" : "fail"} | ${skill.hasHeading ? "ok" : "fail"} | ${skill.scanClean ? "clean" : "flagged"} | ${skill.maxJaccardSimilarity.toFixed(4)} | ${skill.passed ? "PASS" : "FAIL"} |`,
      );
    }
  }

  lines.push(
    "",
    "## Tool Smoke Checks (`*.py`)",
    "",
    "| Run | Agent | Tool | Mode | Checks | Duration | Status |",
    "| --- | --- | --- | --- | --- | ---: | --- |",
  );
  for (const run of report.runs) {
    for (const tool of run.tools) {
      lines.push(
        `| ${tool.runId} | ${tool.agent} | ${tool.name} | ${tool.mode} | ${tool.checks.join(", ") || "none"} | ${tool.durationMs}ms | ${tool.passed ? "PASS" : "FAIL"} |`,
      );
    }
  }

  const failures: string[] = [];
  for (const run of report.runs) {
    if (run.blockedReason) {
      failures.push(`- Run \`${run.runId}\` stopped before model execution: ${run.blockedReason}`);
    }
    for (const skill of run.skills) {
      if (!skill.passed) {
        failures.push(`- Skill \`${skill.relativePath}\`: ${skill.failureReasons.join("; ")}`);
      }
    }
    for (const tool of run.tools) {
      if (!tool.passed) {
        failures.push(`- Tool \`${tool.relativePath}\`: ${tool.error ?? "failed"}`);
      }
    }
  }

  if (failures.length > 0) {
    lines.push("", "## Failures", "", ...failures);
  }

  return `${lines.join("\n")}\n`;
}

// Keep Context type referenced cleanly if downstream callers inspect context helpers
export type { Context };
