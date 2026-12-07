#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { formatDoctorReport, runDoctor } from "./doctor.js";

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function runCli(argv: readonly string[]): Promise<CliRunResult> {
  const [subcommand, ...rest] = argv;
  if (subcommand !== "doctor") {
    const msg =
      subcommand === undefined || subcommand === "--help" || subcommand === "-h"
        ? "Usage: harsi doctor [--fix] [--json] [--pi-home <path>] [--no-sandbox]"
        : `Unknown command '${subcommand}'. Usage: harsi doctor [--fix] [--json] [--pi-home <path>] [--no-sandbox]`;
    return {
      exitCode: subcommand === "--help" || subcommand === "-h" ? 0 : 1,
      stdout: subcommand === "--help" || subcommand === "-h" ? `${msg}\n` : "",
      stderr: subcommand === "--help" || subcommand === "-h" ? "" : `${msg}\n`,
    };
  }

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
      const next = rest[i + 1];
      if (!next) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Missing value for --pi-home\n",
        };
      }
      piHome = next;
      i += 1;
    } else if (arg === "--engram-url") {
      const next = rest[i + 1];
      if (!next) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Missing value for --engram-url\n",
        };
      }
      engramUrl = next;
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
