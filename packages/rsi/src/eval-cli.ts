#!/usr/bin/env node
import { isModelProfile, type ModelProfileTier } from "@harsi/core";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  type EvalRsiOptions,
  formatEvalRsiMarkdown,
  runRsiEval,
} from "./eval-runner.js";

export interface EvalRsiCliOptions extends EvalRsiOptions {
  readonly json: boolean;
  readonly help: boolean;
}

export type ParsedEvalRsiCliArgs =
  | { readonly ok: true; readonly options: EvalRsiCliOptions }
  | { readonly ok: false; readonly stderr: string };

export const EVAL_RSI_USAGE = [
  "Usage:",
  "  eval-rsi [--dir <path>] [--run <runId>] [--faux] [--model <alias|id>] [--profile <small|frontier>] [--pi-home <dir>] [--duplicate-threshold <0..1>] [--no-sandbox] [--ablate] [--json] [--help]",
].join("\n");

function readFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly stderr: string } {
  const next = args[index + 1];
  if (!next || next.startsWith("--")) {
    return { ok: false, stderr: `Missing value for ${flag}\n` };
  }
  return { ok: true, value: next };
}

export function parseEvalRsiArgs(
  argv: readonly string[],
): ParsedEvalRsiCliArgs {
  let harnessDir: string | undefined;
  let runFilter: string | undefined;
  let model: string | undefined;
  let modelProfile: ModelProfileTier | undefined;
  let piHome: string | undefined;
  let duplicateThreshold: number | undefined;
  let forceFaux = false;
  let noSandbox = false;
  let ablate = false;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--ablate") {
      ablate = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--faux") {
      forceFaux = true;
      continue;
    }
    if (arg === "--no-sandbox") {
      noSandbox = true;
      continue;
    }
    if (arg === "--dir" || arg === "--harness-dir") {
      const val = readFlagValue(argv, i, arg);
      if (!val.ok) return val;
      harnessDir = val.value;
      i += 1;
      continue;
    }
    if (arg === "--run") {
      const val = readFlagValue(argv, i, arg);
      if (!val.ok) return val;
      runFilter = val.value;
      i += 1;
      continue;
    }
    if (arg === "--model") {
      const val = readFlagValue(argv, i, arg);
      if (!val.ok) return val;
      model = val.value;
      i += 1;
      continue;
    }
    if (arg === "--profile") {
      const val = readFlagValue(argv, i, arg);
      if (!val.ok) return val;
      if (!isModelProfile(val.value)) return { ok: false, stderr: "Expected --profile small or frontier\n" };
      modelProfile = val.value;
      i += 1;
      continue;
    }
    if (arg === "--pi-home") {
      const val = readFlagValue(argv, i, arg);
      if (!val.ok) return val;
      piHome = val.value;
      i += 1;
      continue;
    }
    if (arg === "--duplicate-threshold") {
      const val = readFlagValue(argv, i, arg);
      if (!val.ok) return val;
      const parsed = Number(val.value);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
        return {
          ok: false,
          stderr: `Invalid --duplicate-threshold value: ${val.value} (expected number in (0, 1])\n`,
        };
      }
      duplicateThreshold = parsed;
      i += 1;
      continue;
    }
    return { ok: false, stderr: `Unknown option: ${arg}\n` };
  }

  return {
    ok: true,
    options: {
      ...(harnessDir ? { harnessDir } : {}),
      ...(runFilter ? { runFilter } : {}),
      ...(model ? { model } : {}),
      ...(modelProfile ? { modelProfile } : {}),
      ...(piHome ? { piHome } : {}),
      ...(duplicateThreshold !== undefined ? { duplicateThreshold } : {}),
      ...(noSandbox ? { noSandbox } : {}),
      mode: forceFaux ? "faux" : model ? "live" : "faux",
      json,
      ablate,
      help,
    },
  };
}

export async function runEvalRsiCli(
  argv: readonly string[],
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const parsed = parseEvalRsiArgs(argv);
  if (!parsed.ok) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `${parsed.stderr}${EVAL_RSI_USAGE}\n`,
    };
  }
  if (parsed.options.help) {
    return {
      exitCode: 0,
      stdout: `${EVAL_RSI_USAGE}\n`,
      stderr: "",
    };
  }

  try {
    const report = await runRsiEval(parsed.options);
    const stdout = parsed.options.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatEvalRsiMarkdown(report);
    return {
      exitCode: report.ok ? 0 : 1,
      stdout,
      stderr: "",
    };
  } catch (error) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${error instanceof Error ? error.message : String(error)}\n`,
    };
  }
}

function isExecutedAsEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return import.meta.url === pathToFileURL(argv1).href;
  }
}

if (isExecutedAsEntrypoint()) {
  runEvalRsiCli(process.argv.slice(2))
    .then((result) => {
      if (result.stdout) {
        process.stdout.write(result.stdout);
      }
      if (result.stderr) {
        process.stderr.write(result.stderr);
      }
      process.exitCode = result.exitCode;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
