#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { formatReplayReport, runReplay } from "./replay.js";

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export const CLI_USAGE_LINES = [
  "Usage:",
  "  harsi doctor [--fix] [--json] [--pi-home <path>] [--no-sandbox] [--engram-url <url>]",
  "  harsi replay <convId> --from <entryId> [--model <alias>] [--role <role>] [--dry-run] [--pi-home <dir>] [--workspace <dir>] [--session-db <path>] [--prompt <text>] [--json]",
] as const;

function formatUsage(): string {
  return CLI_USAGE_LINES.join("\n");
}

function readNextFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly stderr: string } {
  const next = args[index + 1];
  if (!next) {
    return {
      ok: false,
      stderr: `Missing value for ${flag}\n`,
    };
  }
  return { ok: true, value: next };
}

async function runDoctorCommand(rest: readonly string[]): Promise<CliRunResult> {
  let fix = false;
  let json = false;
  let noSandbox = false;
  let piHome: string | undefined;
  let engramUrl: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--fix") {
      fix = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-sandbox") {
      noSandbox = true;
    } else if (arg === "--pi-home") {
      const val = readNextFlagValue(rest, i, "--pi-home");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      piHome = val.value;
      i += 1;
    } else if (arg === "--engram-url") {
      const val = readNextFlagValue(rest, i, "--engram-url");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      engramUrl = val.value;
      i += 1;
    } else {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unknown option for doctor: '${arg}'\n`,
      };
    }
  }

  const report = await runDoctor({
    fix,
    noSandbox,
    ...(piHome ? { piHome } : {}),
    ...(engramUrl ? { engramUrl } : {}),
  });

  const stdout = json
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatDoctorReport(report)}\n`;

  return {
    exitCode: report.exitCode,
    stdout,
    stderr: "",
  };
}

async function runReplayCommand(rest: readonly string[]): Promise<CliRunResult> {
  let convId: string | undefined;
  let fromEntryId: string | undefined;
  let model: string | undefined;
  let role: string | undefined;
  let dryRun = false;
  let json = false;
  let piHome: string | undefined;
  let workspaceDir: string | undefined;
  let sessionDbPath: string | undefined;
  let prompt: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--from") {
      const val = readNextFlagValue(rest, i, "--from");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      fromEntryId = val.value;
      i += 1;
    } else if (arg === "--model") {
      const val = readNextFlagValue(rest, i, "--model");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      model = val.value;
      i += 1;
    } else if (arg === "--role") {
      const val = readNextFlagValue(rest, i, "--role");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      role = val.value;
      i += 1;
    } else if (arg === "--pi-home") {
      const val = readNextFlagValue(rest, i, "--pi-home");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      piHome = val.value;
      i += 1;
    } else if (arg === "--workspace") {
      const val = readNextFlagValue(rest, i, "--workspace");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      workspaceDir = val.value;
      i += 1;
    } else if (arg === "--session-db") {
      const val = readNextFlagValue(rest, i, "--session-db");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      sessionDbPath = val.value;
      i += 1;
    } else if (arg === "--prompt") {
      const val = readNextFlagValue(rest, i, "--prompt");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      prompt = val.value;
      i += 1;
    } else if (!arg.startsWith("-") && convId === undefined) {
      convId = arg;
    } else {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unknown option for replay: '${arg}'\n`,
      };
    }
  }

  if (!convId || !fromEntryId) {
    return {
      exitCode: 1,
      stdout: "",
      stderr:
        "Missing required arguments for replay: harsi replay <convId> --from <entryId>\n",
    };
  }

  try {
    const result = await runReplay({
      convId,
      fromEntryId,
      dryRun,
      ...(model ? { model } : {}),
      ...(role ? { role } : {}),
      ...(piHome ? { piHome } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(sessionDbPath ? { sessionDbPath } : {}),
      ...(prompt ? { prompt } : {}),
    });

    const stdout = json
      ? `${JSON.stringify(result, null, 2)}\n`
      : `${formatReplayReport(result)}\n`;

    return {
      exitCode: result.ok ? 0 : 1,
      stdout,
      stderr: "",
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Replay failed: ${msg}\n`,
    };
  }
}

export async function runCli(argv: readonly string[]): Promise<CliRunResult> {
  const [subcommand, ...rest] = argv;
  if (
    subcommand === undefined ||
    subcommand === "--help" ||
    subcommand === "-h" ||
    subcommand === "help"
  ) {
    return {
      exitCode: subcommand === undefined ? 1 : 0,
      stdout: subcommand === undefined ? "" : `${formatUsage()}\n`,
      stderr: subcommand === undefined ? `${formatUsage()}\n` : "",
    };
  }

  if (subcommand === "doctor") {
    return await runDoctorCommand(rest);
  }
  if (subcommand === "replay") {
    return await runReplayCommand(rest);
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Unknown command '${subcommand}'.\n${formatUsage()}\n`,
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runCli(process.argv.slice(2))
    .then((result) => {
      if (result.stdout.length > 0) {
        process.stdout.write(result.stdout);
      }
      if (result.stderr.length > 0) {
        process.stderr.write(result.stderr);
      }
      process.exitCode = result.exitCode;
    })
    .catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`harsi error: ${msg}\n`);
      process.exitCode = 1;
    });
}
